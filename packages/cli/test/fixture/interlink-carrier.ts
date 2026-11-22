// ACF: CP-ocp-114 2.9 (N-07). TEST-ONLY driver: the managed start that `serve --service` runs, called programmatically
// with a test composition whose N half writes each of its cuts to stderr, so a test sees the carrier reach N's start
// through its real ingress. The command line passes no composition.
import { NodeRuntime } from "@effect/platform-node"
import { Effect } from "effect"
import { ServerProcess } from "../../src/server-process"

ServerProcess.run(
  { mode: "service" },
  { network: { cut: (name) => Effect.sync(() => void process.stderr.write(`FIXTURE-N-CUT ${name}\n`)) } },
).pipe(
  Effect.tap(() => Effect.sync(() => process.exit(process.exitCode ?? 0))),
  NodeRuntime.runMain,
)
