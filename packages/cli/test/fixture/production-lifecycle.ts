// ACF: CP-ocp-113 (C27; the co-owner's check 11). TEST-ONLY driver: the managed start `serve --service` runs, through
// the command's own handler ("serve"), or the same start called with a test composition ("carrier"). A runtime plugin
// replaces only the server's `start` with a recorder: it prints the lifecycle the start built, then ends the launch
// before any server runs. It refuses before any start unless this process's home is the fixture's (`FIXTURE_HOME`).
import { plugin } from "bun"
import { Effect, Option } from "effect"

const composition = { kernel: { cut: () => Effect.void } }

plugin({
  name: "fixture-production-lifecycle",
  setup(build) {
    build.module("@opencode/server/process", () => ({
      loader: "object",
      exports: {
        start: (_options: unknown, lifecycle?: Record<string, unknown>) => {
          const test = lifecycle?.test
          const report = {
            lifecycle: lifecycle !== undefined,
            listener: typeof lifecycle?.onListen === "function",
            keys: lifecycle === undefined ? [] : Object.keys(lifecycle).sort(),
            test: test === undefined ? null : test === composition ? "composition" : "other",
          }
          process.stdout.write(`FIXTURE-LIFECYCLE ${JSON.stringify(report)}\n`)
          return Effect.fail(new Error("FIXTURE: the recorder ends the launch"))
        },
      },
    }))
  },
})

const { Global } = await import("@opencode/util/global")
const home = await Effect.runPromise(
  Global.Service.pipe(
    Effect.map((global) => global.home),
    Effect.provide(Global.layerWith({})),
  ),
)
if (home !== process.env.FIXTURE_HOME) {
  process.stdout.write(`FIXTURE-REFUSED home ${home}\n`)
  process.exit(3)
}

const launch =
  process.argv[2] === "carrier"
    ? (await import("../../src/server-process")).ServerProcess.run({ mode: "service" }, composition)
    : (await import("../../src/commands/handlers/serve")).default({
        service: true,
        stdio: false,
        hostname: Option.none(),
        port: Option.none(),
        cors: [],
      } as never)
await Effect.runPromise(Effect.exit(launch))
process.exit(0)
