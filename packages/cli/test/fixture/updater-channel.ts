// Child process for updater-acf.test.ts. The test starts it with `bun --define OPENCODE_CHANNEL:"<channel>"`, the way
// a build embeds the channel. It records every update-service request and installer command instead of making them.
//
// With a layout argument ("npm" or "volta") the updater sees a copy of the CLI installed as a package: npm's global
// layout, or Volta's image folder (a managed copy). It then runs only apply(), so each recorded probe, installer
// command and update-service request is one apply() made. Without a layout the updater runs from this source checkout,
// where it finds no installed copy to probe or manage, and every operation runs.
import { NodeServices } from "@effect/platform-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, FileSystem, Layer, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { Updater } from "../../src/services/updater"

const root = process.argv[2]!
const layout = process.argv[3] as "npm" | "volta" | undefined
const requests: string[] = []
const commands: string[][] = []
// The installed CLI package. The updater takes it for an installed copy when the executable sits in a package whose
// manifest names it and lists the executable as a bin, and for a Volta-managed copy under tools/image/packages.
const installed = layout
  ? path.join(
      root,
      ...(layout === "volta" ? ["tools", "image", "packages"] : ["lib", "node_modules"]),
      "@opencode",
      "cli",
      "bin",
      "opencode",
    )
  : undefined
if (installed) {
  await mkdir(path.dirname(installed), { recursive: true })
  await writeFile(installed, "binary")
  await writeFile(
    path.join(path.dirname(path.dirname(installed)), "package.json"),
    JSON.stringify({ name: "@opencode/cli", version: "2.2.5", bin: { opencode: "bin/opencode" } }),
  )
}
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
  const fs = yield* FileSystem.FileSystem
  const updater = yield* Updater.Service.pipe(
    Effect.provide(Updater.layer),
    Effect.provide(
      LayerNode.compile(EffectFlock.node, {
        replacements: [Global.node.replace(Layer.succeed(Global.Service, global))],
      }),
    ),
    Effect.provideService(Global.Service, global),
    // The updater locates the running binary through realPath(process.execPath); point it at the installed copy.
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      realPath: (input) => (installed && input === process.execPath ? fs.realPath(installed) : fs.realPath(input)),
    }),
    Effect.provideService(
      AppProcess.Service,
      AppProcess.Service.of({
        ...spawner,
        run: (command) =>
          Effect.sync(() => {
            // ACF: args are Words (a string or Redacted); record them as upstream's updater-install test does.
            const args = command._tag === "StandardCommand" ? command.args.map(String) : []
            if (command._tag === "StandardCommand") commands.push([command.command, ...args])
            // An npm package listing names the installed package, so the updater takes npm for the install method.
            const listing =
              layout === "npm" && command._tag === "StandardCommand" && command.command === "npm" && args[0] === "list"
            return {
              command: command._tag === "StandardCommand" ? command.command : "piped",
              exitCode: 0,
              stdout: listing ? Buffer.from("@opencode/cli@2.2.5\n") : Buffer.alloc(0),
              stderr: Buffer.alloc(0),
              stdoutTruncated: false,
              stderrTruncated: false,
            }
          }),
        runStream: () => Stream.die("Unexpected streaming command"),
      }),
    ),
  )
  if (layout) return { apply: yield* outcome(updater.apply("9.9.9")) }
  return {
    run: yield* outcome(updater.run()),
    check: yield* outcome(updater.check()),
    latest: yield* outcome(updater.latest("npm")),
    upgrade: yield* outcome(updater.upgrade("npm", "9.9.9")),
    apply: yield* outcome(updater.apply("9.9.9")),
  }
}).pipe(Effect.provide(NodeServices.layer), Effect.runPromise)

console.log(JSON.stringify({ result, requests, commands }))
