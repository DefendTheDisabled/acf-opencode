// ACF: CP-int-015. A server started in this process's own environment, as the service starts it: the global folders
// are resolved when the modules load, from the environment the test gave this process. Prints server info's
// experimental `paths`, or `null` when the server reports none; given `--config`, also the configuration documents
// `/api/config` lists, in the order Core applies them.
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
    const get = (route: string) =>
      Effect.promise(() =>
        fetch(new URL(route, base), { headers: { authorization: `Basic ${btoa("opencode:secret")}` } }).then(
          (response) => response.json() as Promise<unknown>,
        ),
      )
    const info = (yield* get("/api/info")) as { experimental?: { paths?: unknown } }
    // One marked line each, since the server may log to stdout too.
    process.stdout.write(`\nPATHS ${JSON.stringify(info.experimental?.paths ?? null)}\n`)
    // Only when asked (the isolated precedence test): ordinary layouts never load or print host-managed configuration.
    if (process.argv.includes("--config")) process.stdout.write(`\nCONFIG ${JSON.stringify(yield* get("/api/config"))}\n`)
  }),
)

await Effect.runPromise(program)
process.exit(0)
