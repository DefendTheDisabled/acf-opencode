export * as ContextContent from "./content.js"

import { Schema } from "effect"
import { Hash } from "@opencode/util/hash"
import type { Target } from "@opencode/plugin/effect/acf-context"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import { SessionMessage } from "@opencode/schema/session-message"
import { SessionHistory } from "../../session/history.js"
import { SessionStored } from "../../session/stored.js"
import type { SessionMessageTable } from "../../session/sql.js"

/** Decoded stored representation, after parts but BEFORE blob hydration. M1c hashes the same representation. */
export type Message = SessionMessage.Info | SessionStored.User
const user = Schema.decodeUnknownSync(SessionStored.User)
const encode = Schema.encodeSync(SessionMessage.Info)
const encodeUser = Schema.encodeSync(SessionStored.User)
type Encoded = ReturnType<typeof encode> | ReturnType<typeof encodeUser>
/** Content inputs, not envelope/replay gates: refusal, recovery notices, shell background and legacy recent text.
 * User rows never reach updateMessage today. Keep canonical attachments, not a duplicate MIME/rendering policy.
 */
const whole = (message: Encoded): unknown => {
  switch (message.type) {
    case "assistant":
      return message.content
    case "user":
      return {
        text: message.text,
        skills: (message.skills ?? []).flatMap((skill) => (skill.text === undefined ? [] : [skill.text])),
        files: (message.files ?? []).map((file) => ({
          mime: file.mime,
          source: file.source,
          name: file.name,
          description: file.description,
          ...("uri" in file ? { uri: file.uri } : { data: file.data }),
        })),
      }
    case "synthetic":
    case "system":
    case "skill":
      return message.text
    case "shell":
      return { command: message.command, output: message.output?.output ?? "" }
    case "location-switched":
      return message.location.directory
    case "compaction":
      return message.status === "completed" ? (message.native?.messages ?? message.summary) : ""
    case "idle":
    case "agent-switched":
    case "model-switched":
      return []
    default:
      return message satisfies never
  }
}

export const decode = (row: typeof SessionMessageTable.$inferSelect): Message =>
  row.type === "user"
    ? user({ ...SessionLegacy.message(row.type, row.data), id: row.id, type: row.type })
    : SessionHistory.decodeMessageRowSync(row)

/** Item targets keep their encoded-item hashes; whole rows exclude time/usage/finish/metadata/selection.
 * Hash canonical decoded content, never an empty assistant envelope or hydrated attachment bytes.
 * M1c passes updateMessage's externalized message (or decode(withParts(row))), not its pre-externalize input.
 */
export function hash(message: Message, target: Target): string | undefined {
  const encoded = message.type === "user" ? encodeUser(message) : encode(message)
  const item =
    target.callID !== undefined
      ? encoded.type === "assistant"
        ? encoded.content.find((item) => item.type === "tool" && item.id === target.callID)
        : undefined
      : target.ordinal !== undefined
        ? encoded.type === "assistant"
          ? encoded.content[target.ordinal]
          : undefined
        : whole(encoded)
  return item === undefined ? undefined : Hash.sha256(JSON.stringify(item))
}
