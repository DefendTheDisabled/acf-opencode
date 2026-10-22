/**
 * Bun, like Node, prints process warnings (a MaxListenersExceededWarning, a deprecation) to stderr through a default
 * "warning" listener named `onWarning`. While the TUI owns the terminal that write paints over the screen until the
 * next redraw. The released CLI never prints them, because it runs with `--no-warnings`; a launch from source does.
 *
 * `routeProcessWarnings` detaches that default printer and hands each warning to `log` instead. The returned
 * function restores the printer. Other "warning" listeners are left alone, and with `--no-warnings` there is no
 * printer to detach, so warnings are still logged.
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
