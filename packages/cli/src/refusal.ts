import { Cause } from "effect"

// ACF (v2.4.3 merge): how the CLI reports a known refusal, an error marked by refuse() in
// packages/client/src/service-probe.ts because its message says what to do. The CLI prints it alone, without a trace,
// and exits 1 as for any failure. The key is tested without importing the client, which this entry point loads lazily.
const known = Symbol.for("acf.refusal")

/**
 * What to write to stderr when `cause` is exactly one known refusal, failed or thrown: its message. Undefined for
 * anything else: an unmarked error, or a cause with more than one reason (a refusal beside a cleanup failure, say),
 * which keeps its full trace.
 */
export function refusalReport(cause: Cause.Cause<unknown>) {
  if (cause.reasons.length !== 1) return undefined
  const reason = cause.reasons[0]!
  const error = Cause.isFailReason(reason) ? reason.error : Cause.isDieReason(reason) ? reason.defect : undefined
  if (!(error instanceof Error) || (error as Error & Record<symbol, unknown>)[known] !== true) return undefined
  return error.message + "\n"
}
