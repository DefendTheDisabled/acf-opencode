export * as ServerProcess from "./server-process"

import { NodeServices } from "@effect/platform-node"
import { Service, refuse } from "@opencode/client/effect/service"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_VERSION } from "./version"
import { AppProcess } from "@opencode/util/process"
import { randomBytes, randomUUID } from "node:crypto"
import { Effect, Option, Redacted, Schema } from "effect"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { Env } from "./env"
import { PortOwner } from "./services/port-owner"
import { ServiceConfig } from "./services/service-config"
import { RetainedImage } from "./services/retained-image"
import { ServiceRegistration } from "./services/service-registration"
import { RemoteTunnel } from "./services/remote-tunnel"
import { WebUi } from "./services/web-ui"
import { databasePath } from "./database-path"
import type { InterlinkPeer } from "@opencode/server/interlink-peer"
import type { InterlinkTestComposition } from "@opencode/server/interlink-test"

export type Mode = "default" | "service" | "stdio"

export type Options = {
  readonly mode: Mode
  readonly hostname?: string
  readonly port?: number
  readonly cors?: readonly string[]
}

// The process effect lives until server shutdown; tracing it would parent every request to one process-lifetime trace.
// ACF: CP-ocp-114 2.9. `test` is a programmatic test composition's carrier only; the command line passes none.
export const run = Effect.fnUntraced(function* (options: Options, test?: InterlinkTestComposition) {
  return yield* processEffect(options, test).pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([Global.node, AppProcess.node]), {
        replacements: [
          Global.node.replace(
            Global.layerWith(process.env.OPENCODE_CONFIG_DIR ? { config: process.env.OPENCODE_CONFIG_DIR } : {}),
          ),
        ],
      }),
    ),
    Effect.provide(NodeServices.layer),
  )
})

const processEffect = Effect.fnUntraced(function* (options: Options, test?: InterlinkTestComposition) {
  const inherited = process.env.OPENCODE_PTY_HANDOFF
  delete process.env.OPENCODE_PTY_HANDOFF
  const handoff =
    inherited === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PersistentPty.Handoff))(inherited).pipe(
          Effect.catch(() =>
            Effect.logWarning("Ignoring invalid PTY restart handoff; persistent terminals will start fresh").pipe(
              Effect.as(undefined),
            ),
          ),
        )
  const global = yield* Global.Service
  // A sandbox may deny $HOME; the service then keeps the cwd it was launched from.
  if (options.mode === "service")
    yield* Effect.try(() => process.chdir(global.home)).pipe(
      Effect.catch((cause) => Effect.logWarning("failed to change service directory to home", { cause })),
    )
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const foreground = options.mode === "default"
      const registrationFile = options.mode === "service" ? yield* ServiceConfig.registrationFile() : undefined
      const config = options.mode === "service" ? yield* ServiceConfig.read() : {}
      const hostname = options.hostname ?? config.hostname ?? "127.0.0.1"
      const port = options.port ?? config.port ?? (options.mode === "service" ? ServiceConfig.defaultPort() : undefined)
      // ACF: a registration file that exists but is not a registration (unreadable, undecodable, or an address that is
      // not http: or https:) may still describe a running service. `incumbent` finds no match in it, which would let
      // this start bind and register over it, so refuse first, naming the file and leaving it as it is: no bind and no
      // Core. A missing file passes. A start through a client (`Service.ensure`) already refuses such a file.
      if (registrationFile !== undefined) yield* Service.requireReadable({ file: registrationFile })
      const findIncumbent =
        registrationFile !== undefined && port !== undefined
          ? Service.incumbent({ file: registrationFile, url: serviceURL(hostname, port) })
          : undefined
      if (findIncumbent !== undefined && (yield* findIncumbent) !== undefined) return
      // Desktop can launch the service directly without injecting its saved environment.
      Object.assign(process.env, ServiceConfig.processEnv(config.env))
      // ACF: CP-ocp-114 2.2 step 2. The one database path, after the saved environment.
      const database = databasePath(global.data)
      // Keep a package-manager or curl install replaceable while the service runs; Desktop updates its own copy.
      if (options.mode === "service" && process.platform === "win32" && RetainedImage.installed(global.home))
        yield* RetainedImage.retain(global.cache, "service")
      const { start } = yield* Effect.promise(() => import("@opencode/server/process"))
      // ACF: CP-ocp-114 2.2a. A start's one contender window, from its first lease or bind contention, never reset.
      let contended: number | undefined
      const window = () => (contended ??= performance.now() + 15_000)
      const environmentPassword = yield* Env.password
      // Keep the lease credential out of the environment inherited by tools.
      if (options.mode === "stdio") {
        delete process.env.OPENCODE_PASSWORD
        delete process.env.OPENCODE_SERVER_PASSWORD
      }
      const password =
        options.mode === "service"
          ? config.password || randomBytes(32).toString("base64url")
          : environmentPassword
            ? Redacted.value(environmentPassword)
            : randomBytes(32).toString("base64url")
      if (!password) return yield* Effect.fail(new Error("Missing server password"))
      const instanceID = randomUUID()
      const transform = yield* WebUi.handler()
      const remote = { urls: [] as ReadonlyArray<string> }
      // ACF: CP-ocp-114 2.2 steps 3-4, immediately before `start`. Only a managed service visits N, only for a
      // reference does N's runtime load, and the lease it takes is released after every later cleanup.
      const peer =
        findIncumbent === undefined
          ? undefined
          : yield* enrolledStart(global, {
              database,
              incumbent: findIncumbent.pipe(Effect.map((found) => found !== undefined)),
              window,
              controls: test?.network,
            })
      if (peer?.type === "incumbent") return
      if (peer?.type === "busy") {
        process.stderr.write(`${peer.message}\n`)
        process.exitCode = 75
        return
      }
      // An ordinary startup failure, not exit 75: the lease was not verified held at the deadline.
      if (peer?.type === "unverified") return yield* Effect.fail(new Error(peer.message))
      const launch = start(
        {
          app: {
            name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
            version: OPENCODE_VERSION,
            channel: OPENCODE_CHANNEL,
          },
          hostname,
          port,
          cors: options.cors ?? config.cors,
          password,
          pty: { handoff },
          simulation: truthy(process.env.OPENCODE_SIMULATE),
          database: {
            path: database,
          },
          models: {
            url: process.env.OPENCODE_MODELS_URL,
            file: process.env.OPENCODE_MODELS_PATH,
            fetch: !truthy(process.env.OPENCODE_DISABLE_MODELS_FETCH),
          },
          config: {
            directory: process.env.OPENCODE_CONFIG_DIR,
            project: !truthy(
              process.env.OPENCODE_CONFIG_PROJECT_DISABLE ?? process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
            ),
            // Config reads .claude only for skills; CLAUDE.md is gated under instructions.
            claude: !(
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS)
            ),
            file: process.env.OPENCODE_CONFIG,
            content: process.env.OPENCODE_CONFIG_CONTENT,
          },
          instructions: {
            claude: !(
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT)
            ),
          },
          // ACF: CP-int-015. Only a managed service has a registration; standalone and foreground runs leave it unset.
          // Upstream #66687 names the managed path's registration `registrationFile`.
          ...(registrationFile === undefined ? {} : { service: { registration: registrationFile } }),
          windows: {
            gitbash: process.env.OPENCODE_GIT_BASH_PATH,
          },
          fs: {
            filewatcher: !truthy(process.env.OPENCODE_FILEWATCHER_DISABLE ?? process.env.OPENCODE_DISABLE_FILEWATCHER),
            fff:
              process.env.OPENCODE_DISABLE_FFF === undefined
                ? process.platform !== "win32"
                : !truthy(process.env.OPENCODE_DISABLE_FFF),
          },
        },
        registrationFile === undefined
          ? undefined
          : {
              onListen: (address, shutdown) =>
                Effect.gen(function* () {
                  if (!config.password) yield* ServiceConfig.password(password)
                  return yield* ServiceRegistration.register({
                    address,
                    password,
                    id: instanceID,
                    file: registrationFile,
                    shutdown,
                  })
                }),
              ...(peer?.peer === undefined ? {} : { peer: peer.peer }),
              ...(test === undefined ? {} : { test }),
            },
        transform,
        () => remote.urls,
      )
      const server = yield* launch.pipe(
        Effect.catch((error) => {
          if (findIncumbent === undefined || !addressInUse(error)) return Effect.fail(error)
          return Effect.gen(function* () {
            const deadline = window()
            while (performance.now() < deadline) {
              const found = yield* findIncumbent.pipe(Effect.timeoutOption(deadline - performance.now()))
              if (Option.isSome(found) && found.value !== undefined) return
              yield* Effect.sleep("100 millis")
              if (performance.now() >= deadline) break
              // Failed binds close their scope; a successful bind may take longer than this window to boot.
              const server = yield* launch.pipe(Effect.catchIf(addressInUse, () => Effect.void))
              if (server !== undefined) return server
            }
            const owner = port === undefined ? undefined : yield* PortOwner.describe(port, hostname)
            // ACF: a known refusal, printed as its message alone (refuse() in client/src/service-probe.ts).
            return yield* Effect.fail(
              refuse(
                new Error(
                  `Managed service port ${port} on ${hostname} is already in use by ${owner ?? "another process"}. ` +
                    "Configure another port with `opencode service set port <port>` and start the service again.",
                  { cause: error },
                ),
              ),
            )
          })
        }),
      )
      if (server === undefined) return
      if (registrationFile !== undefined && config.remote !== undefined && NetAddress.isInetAddress(server.address)) {
        const bound = NetAddress.formatIp(server.address.address)
        // A wildcard bind also listens on loopback, which is all the tunnel needs to reach.
        const target =
          bound === "0.0.0.0" || bound === "::"
            ? `127.0.0.1:${server.address.port}`
            : NetAddress.formatInet(server.address)
        yield* Effect.forkScoped(
          RemoteTunnel.run({
            route: config.remote.route,
            target,
            onURL: (url) => {
              remote.urls = url === undefined ? [] : [url]
            },
          }),
        )
      }
      const url = HttpServer.formatAddress(server.address)
      console.log(options.mode === "stdio" ? JSON.stringify({ url }) : `server listening on ${url}`)
      if (foreground && !environmentPassword) console.log(`server password ${password}`)
      return yield* options.mode === "service"
        ? server.shutdown
        : options.mode === "stdio"
          ? waitForStdinClose()
          : Effect.never
    }).pipe(Effect.annotateLogs({ role: "server" })),
  )
})

/**
 * ACF: CP-ocp-114 2.2 step 3. The pure startup entry reads the public metadata first: an ordinary absent home passes
 * no handle, a valid marker its absent fact, unreadable metadata unavailable. Only a reference loads N's runtime.
 */
const enrolledStart = Effect.fnUntraced(function* <R>(global: Global.Interface, options: InterlinkPeer.Options<R>) {
  const [{ InterlinkPeerStartup: startup }, { InterlinkPeerHandle: handle }] = yield* Effect.promise(() =>
    Promise.all([import("@opencode/server/interlink-peer-startup"), import("@opencode/server/interlink-peer-handle")]),
  )
  // N's home is its record's own, found through the actual state folder; Global.home (which only some launchers set
  // through OPENCODE_TEST_HOME) is left to every non-peer use as it was.
  const observed = yield* Effect.promise(() => startup.observe({ state: global.state, channel: OPENCODE_CHANNEL }))
  if (observed.type !== "reference") return { type: "fixed" as const, peer: handle.fromObservation(observed) }
  const runtime = yield* Effect.tryPromise(() => import("@opencode/server/interlink-peer")).pipe(Effect.option)
  if (Option.isNone(runtime)) return { type: "fixed" as const, peer: handle.unavailable("runtime") }
  return yield* runtime.value.InterlinkPeer.enrolled(
    observed.reference,
    { data: global.data, state: global.state },
    options,
  )
})

function serviceURL(hostname: string, port: number) {
  return `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`
}

function truthy(value?: string) {
  return value === "1" || value?.toLowerCase() === "true"
}

function addressInUse(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if ("code" in error && error.code === "EADDRINUSE") return true
  return "cause" in error && addressInUse(error.cause)
}

function waitForStdinClose() {
  return Effect.callback<void>((resume) => {
    const close = () => resume(Effect.void)
    process.stdin.once("end", close)
    process.stdin.once("close", close)
    process.stdin.resume()
    if (process.stdin.readableEnded || process.stdin.destroyed) close()
    return Effect.sync(() => {
      process.stdin.off("end", close)
      process.stdin.off("close", close)
      process.stdin.pause()
    })
  })
}
