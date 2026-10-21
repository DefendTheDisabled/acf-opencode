import { Locale } from "../../util/locale"

/** Round the last displayed unit up: a long wait must never appear to be due early. */
export function retryCountdown(at: number, now: number, compaction = false) {
  const remaining = Math.max(0, at - now)
  if (remaining === 0) return compaction ? "Retrying now" : "Retry due"
  if (remaining < 60_000) return `Retrying in ${Math.ceil(remaining / 1_000)}s`
  const duration = (() => {
    if (remaining < 3_600_000) return `${Math.ceil(remaining / 60_000)}m`
    if (remaining < 86_400_000) {
      const minutes = Math.ceil(remaining / 60_000)
      return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`
    }
    const hours = Math.ceil(remaining / 3_600_000)
    return `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ""}`
  })()
  const time = new Date(at).toDateString() === new Date(now).toDateString() ? Locale.time(at) : Locale.datetime(at)
  return `Retrying in ${duration} (${time})`
}
