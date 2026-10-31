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

export const decode = (row: typeof SessionMessageTable.$inferSelect): Message =>
  row.type === "user"
    ? user({ ...SessionLegacy.message(row.type, row.data), id: row.id, type: row.type })
    : SessionHistory.decodeMessageRowSync(row)

/** Hash the canonical encoded decoded item, never an empty assistant envelope or hydrated attachment bytes.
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
        : encoded
  return item === undefined ? undefined : Hash.sha256(JSON.stringify(item))
}
