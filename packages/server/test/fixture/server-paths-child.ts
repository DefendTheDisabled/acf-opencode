// ACF: CP-int-015. A server started in this process's own environment, as the service starts it: the global folders
// are resolved when the modules load, from the environment the test gave this process. Prints server info's
// experimental `paths`, or `null` when the server reports none.
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { ServerProcess } from "../../src/process"

const program = Effect.scoped(
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test-version" },
      database: { path: ":memory:" },
      models: { fetch: false },
      fs: { filewatcher: false },
      // As the CLI passes it (packages/cli/src/server-process.ts).
      config: { directory: process.env.OPENCODE_CONFIG_DIR, project: false },
    })
    const base = HttpServer.formatAddress(server.address)
    const info = yield* Effect.promise(() =>
      fetch(new URL("/api/info", base), { headers: { authorization: `Basic ${btoa("opencode:secret")}` } }).then(
        (response) => response.json() as Promise<{ experimental?: { paths?: unknown } }>,
      ),
    )
    // One marked line, since the server may log to stdout too.
    process.stdout.write(`\nPATHS ${JSON.stringify(info.experimental?.paths ?? null)}\n`)
  }),
)

await Effect.runPromise(program)
process.exit(0)
