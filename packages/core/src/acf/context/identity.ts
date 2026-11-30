export * as ContextIdentity from "./identity.js"

import {
  AssistantMessage,
  type ContentPart,
  Message,
  SystemMessage,
  ToolMessage,
  UserMessage,
} from "@opencode/ai/effect"
import type { PresentedMessage, Source, Sources } from "@opencode/plugin/effect/acf-context"
import type { LabelPlan } from "./labels.js"
import type { SessionMessage } from "@opencode/schema/session-message"
import { SessionRecentText } from "../../session/recent-text.js"

export type ItemPositions = ReadonlyMap<SessionMessage.ID, ReadonlyMap<string, number>>
export const items = (rows: readonly PresentedMessage[]): ItemPositions =>
  new Map(
    rows.flatMap((row) =>
      row.type === "assistant"
        ? [
            [
              row.id,
              new Map(row.content.flatMap((item, index) => (item.type === "tool" ? [[item.id, index] as const] : []))),
            ] as const,
          ]
        : [],
    ),
  )

/** A trailing plan can represent an unconverted row, but never a refused or non-abort failed provider turn. */
export const unconverted = (plan: readonly LabelPlan[]) => {
  const trailing = new Set(plan.filter((item) => item.kind === "trailing").map((item) => item.messageID))
  return (row: PresentedMessage, messages: Message[]): Message[] => {
    if (
      messages.length ||
      row.type !== "assistant" ||
      SessionRecentText.refused(row) ||
      (row.error !== undefined && row.error.type !== "aborted") ||
      !trailing.has(row.id)
    )
      return messages
    // Hooks see the row at its original position; apply() adds its single label part afterwards.
    return [Message.make({ id: row.id, role: "assistant", content: [] })]
  }
}

/** A result has one absolute stored item; an aggregate assistant/native window is sourced to its row. */
export const source = (row: PresentedMessage, message: Message, positions?: ItemPositions): Source => {
  const result = message.role === "tool" && message.content.length === 1 ? message.content[0] : undefined
  const item =
    row.type === "assistant" && result?.type === "tool-result"
      ? (positions?.get(row.id)?.get(result.id) ??
        row.content.findIndex((part) => part.type === "tool" && part.id === result.id))
      : -1
  return { row: row.id, ...(item < 0 ? {} : { item }) }
}

const plainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Apply only to surviving object identities. A hook-created replacement is deliberately not guessed by ID. */
export function apply(messages: Message[], plan: readonly LabelPlan[], sources: Map<Message, Source>): Message[] {
  if (!plan.length) return messages
  const trailing = new Map<string, LabelPlan>(
    plan.filter((item) => item.kind === "trailing").map((item) => [item.messageID, item]),
  )
  const tools = new Map<string, Extract<LabelPlan, { kind: "tool" }>>(
    plan.flatMap((item) => (item.kind === "tool" ? [[`${item.messageID}\0${item.callID}`, item] as const] : [])),
  )
  const last = new Map(
    messages.flatMap((message) => {
      const source = sources.get(message)
      return source ? [[source.row, message] as const] : []
    }),
  )
  // Hooks and request-only tails have already run. Strip the whole terminal placeholder suffix, not real content.
  const end = messages.findLastIndex((message) => {
    const source = sources.get(message)
    return (
      message.role !== "assistant" ||
      message.content.length > 0 ||
      !source ||
      !trailing.has(source.row) ||
      last.get(source.row) !== message
    )
  })
  return (end === messages.length - 1 ? messages : messages.slice(0, end + 1)).map((message) => {
    const source = sources.get(message)
    if (!source) return message
    const suffix = trailing.get(source.row)
    const content =
      suffix && last.get(source.row) === message
        ? [...message.content, Message.text(suffix.text)]
        : message.content.map((part) => {
            if (part.type !== "tool-result") return part
            const label = tools.get(`${source.row}\0${part.id}`)
            if (!label || part.providerExecuted) return part
            if (label.format === "error") {
              if (part.result.type !== "error") return part
              const value = part.result.value
              if (!plainRecord(value) || !plainRecord(value.error) || typeof value.error.message !== "string")
                return part
              return {
                ...part,
                result: {
                  ...part.result,
                  value: { ...value, error: { ...value.error, message: value.error.message + label.text } },
                },
              }
            }
            if (part.result.type === "text")
              return { ...part, result: { ...part.result, value: part.result.value + label.text } }
            if (part.result.type !== "content") return part
            return {
              ...part,
              result: { ...part.result, value: [...part.result.value, { type: "text" as const, text: label.text }] },
            }
          })
    if (content.length === message.content.length && content.every((part, index) => part === message.content[index]))
      return message
    return carry(message, withContent(message, content), sources)
  })
}

/**
 * Rebuilds a message in its own role's class (v2.4.3 split `Message` by role). A label adds a text part or edits a
 * tool result, so each role keeps its part types; a trailing label never ends on a tool message, whose rows get a
 * tool label instead. The role constructor rejects any other part.
 */
const withContent = (message: Message, content: ReadonlyArray<ContentPart>): Message => {
  switch (message.role) {
    case "system":
      return new SystemMessage({ ...message, content: content as SystemMessage["content"] })
    case "user":
      return new UserMessage({ ...message, content: content as UserMessage["content"] })
    case "assistant":
      return new AssistantMessage({ ...message, content: content as AssistantMessage["content"] })
    case "tool":
      return new ToolMessage({ ...message, content: content as ToolMessage["content"] })
  }
}

/** Every Core copy of a sourced request message keeps its source; an unchanged message is returned as it is. */
export const carry = <M extends Message>(message: Message, result: M, sources?: Map<Message, Source>): M => {
  const source = result === message ? undefined : sources?.get(message)
  if (source) sources?.set(result, source)
  return result
}

/** Only current request objects are exposed to projection; historical identities are not a second transcript. */
export const current = (messages: readonly Message[], sources: Sources): Sources =>
  sources.size === 0
    ? sources
    : new Map(
        messages.flatMap((message) => {
          const source = sources.get(message)
          return source ? [[message, source] as const] : []
        }),
      )
