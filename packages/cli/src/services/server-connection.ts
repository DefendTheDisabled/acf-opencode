import { Service, refuse, type Endpoint, type EnsureOptions } from "@opencode/client/effect/service"
import { ClientError, isUnauthorizedError, OpenCode } from "@opencode/client/promise"
import { OPENCODE_VERSION } from "../version"
import { Effect, Option, Redacted } from "effect"
import { Server, Standalone } from "../commands/commands"
import { Env } from "../env"
import { ServiceConfig } from "./service-config"
import { start } from "./standalone"
import { errorMessage } from "../util/error"

export type Args = {
  readonly server?: string
  readonly standalone?: boolean
  readonly mismatch?: "replace" | "ignore" | "error"
  /**
   * Upstream (#61564): when false, use a standalone server if no background service is running.
   * ACF: not honored. A command that needs a server starts or reuses the managed background service, as before the
   * merge, so concurrent starts for the same configured address converge on one listener; `--standalone` and a
   * disabled service are the deliberate private paths.
   */
  readonly autostart?: boolean
  readonly onStart?: EnsureOptions["onStart"]
}

export type Resolved = {
  readonly endpoint: Endpoint
  readonly service?: ReturnType<typeof managedService>
  /** A private server started for this command alone. */
  readonly standalone?: boolean
}

export const resolve = Effect.fn("cli.server-connection.resolve")(function* (args: Args = {}) {
  const serverFlag = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
  const standaloneFlag = yield* Effect.serviceOption(Standalone)
  const server = args.server ?? Option.getOrUndefined(serverFlag)
  const standalone = args.standalone ?? Option.getOrElse(standaloneFlag, () => false)
  if (server !== undefined && standalone)
    return yield* Effect.fail(refuse(new Error("--server and --standalone cannot be combined")))
  if (server !== undefined) {
    const password = yield* Env.password
    const endpoint = {
      url: server,
      auth: password ? { type: "basic" as const, username: "opencode", password: Redacted.value(password) } : undefined,
    } satisfies Endpoint
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const health = yield* Effect.tryPromise({
      try: () => client.server.info({ signal: AbortSignal.timeout(5_000) }),
      catch: (cause) => connectError(endpoint, cause),
    })
    if (health.version !== OPENCODE_VERSION)
      process.stderr.write(
        `Warning: Server at ${endpoint.url} has version ${health.version}; this client is ${OPENCODE_VERSION}. Continuing anyway.\n`,
      )
    return { endpoint } satisfies Resolved
  }
  if (standalone || (yield* ServiceConfig.read()).disabled === true) {
    return { endpoint: yield* start(), standalone: true } satisfies Resolved
  }

  const mismatch = args.mismatch ?? "ignore"
  const options = yield* ServiceConfig.options({ checkVersion: mismatch !== "ignore" })
  // ACF: upstream #61564's `autostart: false` (a private server for `opencode run` when no service is running) is not
  // honored. A private server neither binds the service's address nor registers, so a second command, or a service
  // starting meanwhile, cannot see it. Concurrent managed starts for the same configured address converge on one
  // listener: the contender that binds the address serves, and the others find it and exit. That is not a database
  // lock: services configured with different addresses over one database are not kept apart, and a replacement for a
  // registered address that stopped answering does not wait for the old process to close its database.
  let started = false
  const endpoint = yield* waiting(
    resolveManaged(
      {
        ...options,
        onStart: (reason, previousVersion) => {
          started = true
          args.onStart?.(reason, previousVersion)
        },
      },
      mismatch,
    ),
    () => started,
  )
  return { endpoint, service: managedService(options) } satisfies Resolved
})

// ACF: V2-82. Service.ensure waits minutes for a registered service that stopped answering; say so
// instead of leaving the terminal blank. Once ensure starts a server, onStart reports progress and the update screen
// may own the terminal.
const waiting = <A, E, R>(effect: Effect.Effect<A, E, R>, started: () => boolean = () => false) =>
  Effect.raceFirst(
    effect,
    Effect.sleep("5 seconds").pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (!started()) process.stderr.write("Waiting for the background server to respond...\n")
        }),
      ),
      Effect.andThen(Effect.never),
    ),
  )

function managedService(options: EnsureOptions) {
  const reconnectOptions = { ...options, version: undefined }
  return {
    reconnect: () => Service.ensure(reconnectOptions),
    restart: () =>
      Effect.gen(function* () {
        yield* Service.stop({ file: options.file, pty: "handoff" })
        yield* Service.ensure(reconnectOptions)
      }),
  }
}

export const shutdownPersistentPty = Effect.fn("cli.server-connection.shutdown-persistent-pty")(function* (
  options: EnsureOptions,
) {
  const endpoint = yield* Service.discover({ ...options, version: undefined })
  if (!endpoint) return
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  yield* Effect.tryPromise(() => client.experimental.persistentPty.shutdown())
})

const resolveManaged = Effect.fnUntraced(function* (options: EnsureOptions, mismatch: NonNullable<Args["mismatch"]>) {
  if (mismatch === "replace") return yield* Service.ensure(options)
  if (mismatch === "ignore") return yield* Service.ensure({ ...options, version: undefined })

  const compatible = yield* Service.discover(options)
  if (compatible !== undefined) return compatible
  const existing = yield* Service.discover({ ...options, version: undefined })
  if (existing !== undefined)
    return yield* Effect.fail(new Error("Background server version does not match this client"))
  return yield* Service.ensure(options)
})

function connectError(endpoint: Endpoint, cause: unknown) {
  // ACF: known refusals, printed as their message alone (refuse() in packages/client/src/service-probe.ts).
  if (isUnauthorizedError(cause)) {
    return refuse(
      new Error(
        endpoint.auth === undefined
          ? `Server at ${endpoint.url} requires a password; set OPENCODE_PASSWORD`
          : `Server at ${endpoint.url} rejected the password`,
        { cause },
      ),
    )
  }
  if (cause instanceof ClientError && cause.reason === "Transport")
    return new Error(`Could not reach server at ${endpoint.url}: ${errorMessage(cause.cause ?? cause)}`, { cause })
  return new Error(
    `Server at ${endpoint.url} did not provide a compatible V2 health response: ${errorMessage(cause)}`,
    { cause },
  )
}

export * as ServerConnection from "./server-connection"
