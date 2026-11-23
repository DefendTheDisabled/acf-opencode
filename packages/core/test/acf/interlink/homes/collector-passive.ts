// CP-ocp-115 §2.6: export a native producer fact, never a Slice C classification.
import type { KRows } from "../peer/h/read"
import { nativeStoredNotices, requireFact } from "./assert"
import type { Home, Homes } from "./home"
import { digest } from "./report"

/** The actual stopped copy of the one passive row already exercised by K-H-PASSIVE. */
export async function passiveCorpusEvidence(
  homes: Homes,
  home: Home,
  rows: KRows,
  input: { readonly item: string; readonly caller: string; readonly text: string },
) {
  await homes.offlineDatabase(home)
  const message = rows.outbox.find((row) => row.id === input.item && row.local_session === input.caller)
  requireFact(message?.kind === "message" && message.delivery === "accepted" && message.attempts === 2 && message.told,
    "Passive corpus requires the actual accepted second-attempt message")
  const notice = rows.localRows.find((row) => row.id === message.told && row.task === message.id && row.recipient_session === input.caller)
  // Passive by native's own record under the notice's ID (its stored-notice marker), never the row's payload, which
  // promotion clears (`il/projectors.ts:58-65`); K-H-PASSIVE reads the same record.
  const record = notice ? rows.native[notice.id] : undefined
  requireFact(notice?.kind === "notice" && notice.notice === "delivery" && record?.stored === true && record.text === input.text,
    "K's stopped message must name its exact unwaking delivery notice")
  const native = await nativeStoredNotices(home, input.caller, input.item, (text) => text === input.text)
  requireFact(native.length === 1 && native[0].id === notice.id, "Stopped native inbox/history does not contain K's unique marked notice")
  return {
    case: "K-H-PASSIVE",
    caller: input.caller,
    item: message.id,
    committedAttempts: message.attempts,
    receipt: message.delivery,
    storedNotice: {
      id: notice.id,
      notice: notice.notice,
      // No wake: shown by native's stored-notice marker on this ID (`record.stored`), not by the cleared row payload.
      wake: false,
      wakeBasis: "native stored-notice marker",
      storage: native[0].source,
      data: native[0].data,
      dataSha256: digest(native[0].data),
    },
  }
}
