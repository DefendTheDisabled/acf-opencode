/**
 * Bun and Node print process warnings (a MaxListenersExceededWarning, a deprecation) to stderr through their default
 * "warning" listener, named `onWarning` by both runtimes. While the TUI owns the terminal that write paints over the
 * screen until the next redraw. The released Bun CLI never prints them, because it is compiled with `--no-warnings`;
 * a launch from source does.
 *
 * `routeProcessWarnings` detaches that printer and hands each warning to `log` instead; other "warning" listeners
 * are left alone, and with `--no-warnings` there is no printer to detach, so warnings are still logged. It serves
 * one owner of the terminal at a time: call the returned restore once, when that owner releases the terminal. It is
 * not a dispatcher for overlapping callers.
 */
export function routeProcessWarnings(log: (warning: Error) => void) {
  const printers = process.listeners("warning").filter((listener) => listener.name === "onWarning")
  printers.forEach((listener) => process.off("warning", listener))
  process.on("warning", log)
  return () => {
    process.off("warning", log)
    printers.forEach((listener) => process.on("warning", listener))
  }
}

type WarningFields = Error & { code?: unknown; detail?: unknown; type?: unknown; count?: unknown }

/** What a logged warning keeps: its scalar diagnostic fields and stack, never the emitter it may carry. */
export function warningTags(warning: Error) {
  const fields: WarningFields = warning
  // A MaxListenersExceededWarning's `type` is the event name, which may be a symbol.
  const scalar = (value: unknown) =>
    typeof value === "string" || typeof value === "number"
      ? value
      : typeof value === "symbol"
        ? String(value)
        : undefined
  return Object.fromEntries(
    Object.entries({
      name: warning.name,
      message: warning.message,
      code: scalar(fields.code),
      detail: scalar(fields.detail),
      type: scalar(fields.type),
      count: scalar(fields.count),
      stack: warning.stack,
    }).filter((entry) => entry[1] !== undefined),
  )
}
