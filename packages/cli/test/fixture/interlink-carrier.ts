// ACF: CP-ocp-114 2.9 (N-07). TEST-ONLY driver: the managed start that `serve --service` runs, called programmatically
// with a test composition whose N half writes each of its cuts, and its store's existing fault points, to stderr, so a
// test sees the carrier reach N's start through its real ingress and where the start is. The command line passes none.
import { NodeRuntime } from "@effect/platform-node"
import { Cause, Effect } from "effect"
import { ServerProcess } from "../../src/server-process"

ServerProcess.run(
  { mode: "service" },
  {
    network: {
      cut: (name) => Effect.sync(() => void process.stderr.write(`FIXTURE-N-CUT ${name}\n`)),
      store: { cut: (name) => void process.stderr.write(`FIXTURE-STORE-CUT ${name}\n`) },
    },
  },
).pipe(
  Effect.tap(() => Effect.sync(() => process.exit(process.exitCode ?? 0))),
  // As the command line does: a startup failure's reason goes to stderr.
  Effect.tapCause((cause) =>
    Effect.sync(() => void (Cause.hasInterruptsOnly(cause) || process.stderr.write(`${Cause.pretty(cause)}\n`))),
  ),
  NodeRuntime.runMain({ disableErrorReporting: true }),
)
