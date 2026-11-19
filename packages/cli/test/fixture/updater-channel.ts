// Child process for updater-acf.test.ts. The test starts it with `bun --define OPENCODE_CHANNEL:"<channel>"`, the way
// a build embeds the channel. It records every update-service request and installer command instead of making them.
import { NodeServices } from "@effect/platform-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Layer, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import path from "node:path"
import { Updater } from "../../src/services/updater"

const root = process.argv[2]!
const requests: string[] = []
const commands: string[][] = []
globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    requests.push(input instanceof Request ? input.url : input.toString())
    return Response.json({ version: "9.9.9", metadata: { package: "opencode-ai" } })
  },
  { preconnect: fetch.preconnect },
)
const global = Global.make({
  home: path.join(root, "home"),
  data: path.join(root, "data"),
  cache: path.join(root, "cache"),
  config: path.join(root, "config"),
  state: path.join(root, "state"),
  tmp: path.join(root, "tmp"),
  bin: path.join(root, "bin"),
  log: path.join(root, "log"),
  repos: path.join(root, "repos"),
})

const outcome = <A>(effect: Effect.Effect<A, Error>) =>
  effect.pipe(
    Effect.map((value) => ({ value: value ?? null })),
    Effect.catch((error) => Effect.succeed({ error: `${error.name}: ${error.message}` })),
  )

const result = await Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const updater = yield* Updater.Service.pipe(
    Effect.provide(Updater.layer),
    Effect.provide(
      LayerNode.compile(EffectFlock.node, {
        replacements: [Global.node.replace(Layer.succeed(Global.Service, global))],
      }),
    ),
    Effect.provideService(Global.Service, global),
    Effect.provideService(
      AppProcess.Service,
      AppProcess.Service.of({
        ...spawner,
        run: (command) =>
          Effect.sync(() => {
            if (command._tag === "StandardCommand") commands.push([command.command, ...command.args])
            return {
              command: command._tag === "StandardCommand" ? command.command : "piped",
              exitCode: 0,
              stdout: Buffer.alloc(0),
              stderr: Buffer.alloc(0),
              stdoutTruncated: false,
              stderrTruncated: false,
            }
          }),
        runStream: () => Stream.die("Unexpected streaming command"),
      }),
    ),
  )
  return {
    run: yield* outcome(updater.run()),
    check: yield* outcome(updater.check()),
    latest: yield* outcome(updater.latest("npm")),
    upgrade: yield* outcome(updater.upgrade("npm", "9.9.9")),
    apply: yield* outcome(updater.apply("9.9.9")),
  }
}).pipe(Effect.provide(NodeServices.layer), Effect.runPromise)

console.log(JSON.stringify({ result, requests, commands }))
