/**
 * Context usage as a share of the input the model accepts, else of its whole context window; null when the
 * model is unknown. The TUI gauge uses the same denominator (`packages/tui/src/util/session.ts` usageLimit).
 */
export function usagePercent(total: number, limit: { context?: number; input?: number } | undefined) {
  const denominator = limit?.input || limit?.context
  return denominator ? Math.round((total / denominator) * 100) : null
}

export function createSessionContextFormatter(locale: string) {
  // The fields luxon's DATETIME_MED preset passed to Intl; output is identical.
  const dateTime = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  })

  return {
    number(value: number | null | undefined) {
      if (value === undefined) return "—"

      if (value === null) return "—"

      return value.toLocaleString(locale)
    },
    percent(value: number | null | undefined) {
      if (value === undefined) return "—"

      if (value === null) return "—"

      return value.toLocaleString(locale) + "%"
    },
    time(value: number | undefined) {
      if (!value) return "—"

      return dateTime.format(value)
    },
  }
}
