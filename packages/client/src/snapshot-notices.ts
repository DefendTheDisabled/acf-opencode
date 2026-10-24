export * as SnapshotNotices from "./snapshot-notices.js"

import type { Snapshot } from "@opencode/schema/snapshot"

export type Message = {
  readonly snapshotCoverage?: Snapshot.Coverage
  readonly snapshotNotice?: Snapshot.Presentation
}

export const recovered = "Snapshot capture is working again."
export const messagesOnly = "Only message history was changed; file snapshots were unavailable."
export const previewUnavailable = "File preview unavailable."
const acknowledgement =
  "Snapshot capture is failing. Capture failure prevents /undo from reverting file changes made during affected turns. Details are in the transcript."

export function acknowledge(resumed: boolean) {
  return resumed
    ? acknowledgement.replace("Snapshot capture is failing.", "Snapshot capture failed and is working again.")
    : acknowledgement
}

export function due(message: Message) {
  return !!((message.snapshotNotice?.notice && message.snapshotNotice.text) || message.snapshotNotice?.resumed)
}

export function lines(message: Message, recovery: string = recovered) {
  const notice = message.snapshotNotice
  return [notice?.notice ? notice.text : undefined, notice?.resumed ? recovery : undefined].filter(
    (text): text is string => !!text,
  )
}

/** One session's chronological presentation, not authority. Ordinary acknowledge:false is not suppression. */
export function pending(messages: Iterable<Message>, confirmed: (key: string) => boolean) {
  const episodes = new Map<string, { key: string; recovered: boolean; suppressed: boolean }>()
  for (const message of messages) {
    const notice = message.snapshotNotice
    if (!notice && message.snapshotCoverage?.status === "unavailable") {
      episodes.forEach((episode) => {
        episode.suppressed = !episode.recovered
      })
    }
    if (!notice) continue
    const key = JSON.stringify([notice.scope, notice.episode])
    if (confirmed(key)) continue
    if (notice.acknowledge || (notice.notice === "first" && notice.resumed))
      episodes.set(key, episodes.get(key) ?? { key, recovered: false, suppressed: false })
    const episode = episodes.get(key)
    if (!episode) continue
    episode.recovered ||= notice.resumed === true
    if (episode.recovered) episode.suppressed = false
    if (message.snapshotCoverage?.status === "unavailable") episode.suppressed = !episode.recovered
    else if (notice.ordinal !== undefined) episode.suppressed = false
  }
  return [...episodes.values()].find((episode) => !episode.suppressed)
}
