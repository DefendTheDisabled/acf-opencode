import { expect } from "bun:test"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { Deferred, Effect, Schedule } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { EnvironmentUnavailable } from "@opencode/core/environment/unavailable"
import { Location } from "@opencode/core/location"
import { McpStdio } from "@opencode/core/mcp/stdio"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Pty } from "@opencode/core/pty"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionEnvironment } from "@opencode/core/session/environment"
import { Shell } from "@opencode/core/shell"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { withEnv } from "./fixture/env"
import { hostEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { tempLocationLayer } from "./fixture/location"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const flags = "--no-env-file --conditions=browser"
const read = "[process.env.BUN_OPTIONS ?? null, process.env.OPENCODE_ACF_RUNTIME_BUN_OPTIONS ?? null]"
// ConPTY emits an OSC window title and pads cursor-positioned lines; retain all ordinary output.
const plain = (text: string) =>
  stripVTControlCharacters(text.replace(/\x1b\]0;[^\x07]*\x07/g, ""))
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join("\n")
    .trim()
const cases = [
  { name: "equal", options: flags, marker: flags, expected: [null, null], build: "node" },
  {
    name: "different",
    options: "--no-env-file --smol",
    marker: flags,
    expected: ["--no-env-file --smol", flags],
    build: "node",
  },
  { name: "unmarked", options: flags, marker: undefined, expected: [flags, null], build: "browser" },
]

for (const item of cases) {
  for (const options of [undefined, { extendEnv: true, env: {} }, { extendEnv: false }]) {
    it.live(`C6 spawner ${item.name}, ${JSON.stringify(options)}`, () =>
      withEnv({ BUN_OPTIONS: item.options, OPENCODE_ACF_RUNTIME_BUN_OPTIONS: item.marker }, () =>
        Effect.gen(function* () {
          const environment = yield* Environment.Service
          const spawner = environment.spawner
          expect(
            JSON.parse(
              yield* spawner.string(
                ChildProcess.make(
                  process.execPath,
                  ["--no-env-file", "-e", `console.log(JSON.stringify(${read}))`],
                  options,
                ),
              ),
            ),
          ).toEqual(item.expected)
          expect(process.env.BUN_OPTIONS).toBe(item.options)
        }).pipe(Effect.provide(hostEnvironmentLayer)),
      ),
    )
  }
}

for (const extendEnv of [true, false]) {
  it.live(`C6 spawner preserves declared flags, extendEnv=${extendEnv}`, () =>
    withEnv({ BUN_OPTIONS: flags, OPENCODE_ACF_RUNTIME_BUN_OPTIONS: flags }, () =>
      Effect.gen(function* () {
        const environment = yield* Environment.Service
        const spawner = environment.spawner
        const env = { BUN_OPTIONS: flags }
        expect(
          JSON.parse(
            yield* spawner.string(
              ChildProcess.make(process.execPath, ["--no-env-file", "-e", `console.log(JSON.stringify(${read}))`], {
                env,
                extendEnv,
              }),
            ),
          ),
        ).toEqual([flags, null])
      }).pipe(Effect.provide(hostEnvironmentLayer)),
    ),
  )
}

for (const site of ["shell", "session shell", "pty", "persistent"] as const) {
  for (const item of cases.concat(
    site === "pty"
      ? [{ name: "declared", options: flags, marker: flags, expected: [flags, "declared"], build: "browser" }]
      : [],
  )) {
    it.live(`C6 ${site} ${item.name} and conditional package resolution`, () =>
      withEnv({ BUN_OPTIONS: item.options, OPENCODE_ACF_RUNTIME_BUN_OPTIONS: item.marker }, () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          const output = path.join(tmp.path, "result.json")
          yield* Effect.promise(async () => {
            await Bun.write(
              path.join(tmp.path, "node_modules/cp091-probe/package.json"),
              JSON.stringify({ exports: { browser: "./browser.js", default: "./node.js" } }),
            )
            await Bun.write(path.join(tmp.path, "node_modules/cp091-probe/browser.js"), 'export default "browser"')
            await Bun.write(path.join(tmp.path, "node_modules/cp091-probe/node.js"), 'export default "node"')
          })
          const target = output.replaceAll("\\", "/")
          const code = `const fs = require("node:fs"); const result = [...${read}, (await import("cp091-probe")).default]; fs.writeFileSync(${JSON.stringify(target + ".tmp")}, JSON.stringify(result)); fs.renameSync(${JSON.stringify(target + ".tmp")}, ${JSON.stringify(target)})`
          const expected = site === "pty" && item.name === "equal" ? ["", ""] : item.expected
          yield* Effect.gen(function* () {
            if (site === "shell" || site === "session shell") {
              const shell = yield* Shell.Service
              const sessionID = SessionSchema.ID.make("ses_c6")
              if (site === "session shell") {
                const environments = yield* SessionEnvironment.Service
                yield* environments.set(sessionID, {
                  PATH: process.env.PATH ?? "",
                  BUN_OPTIONS: item.options,
                  ...(item.marker === undefined ? {} : { OPENCODE_ACF_RUNTIME_BUN_OPTIONS: item.marker }),
                })
              }
              const info = yield* shell.create({
                shell: "bash",
                command: `"${process.execPath.replaceAll("\\", "/")}" --no-env-file -e '${code}'`,
                cwd: tmp.path,
                agentTemp: true,
                metadata: site === "session shell" ? { sessionID } : {},
              })
              expect(yield* shell.result(info)).toMatchObject({ info: { exit: 0 } })
            }
            if (site === "pty") {
              const pty = yield* Pty.Service
              const baseline = { ...process.env }
              delete baseline.BUN_OPTIONS
              delete baseline.OPENCODE_ACF_RUNTIME_BUN_OPTIONS
              const revision = Bun.spawnSync([process.execPath, "--no-env-file", "--revision"], { env: baseline })
              expect(revision.exitCode).toBe(0)
              expect(revision.stderr.toString()).toBe("")
              const ready = yield* Deferred.make<void, Error>()
              const text = { value: "" }
              const info = yield* pty.create({
                command: process.execPath,
                args: [
                  "--no-env-file",
                  "-e",
                  `${code}; const revision = require("node:child_process").spawnSync(process.execPath, ["--no-env-file", "--revision"], {encoding:"utf8"}); console.log("C6_REVISION " + revision.stdout.trim()); console.log("C6_STDERR " + JSON.stringify(revision.stderr)); console.log("C6_STATUS " + revision.status); console.log("C6_BUILD " + result[2]); console.log("C6_READY"); process.stdin.resume()`,
                ],
                cwd: tmp.path,
                env:
                  item.name === "declared"
                    ? { BUN_OPTIONS: flags, OPENCODE_ACF_RUNTIME_BUN_OPTIONS: "declared" }
                    : undefined,
              })
              yield* Effect.addFinalizer(() => pty.remove(info.id).pipe(Effect.ignore))
              const attachment = yield* pty.attach(info.id, {
                onData: (chunk) => {
                  text.value += chunk
                  if (text.value.includes("C6_READY")) Deferred.doneUnsafe(ready, Effect.void)
                },
                onEnd: () =>
                  Deferred.doneUnsafe(ready, Effect.fail(new Error(`PTY ended before its report: ${text.value}`))),
              })
              text.value = attachment.replay
              attachment.activate()
              if (text.value.includes("C6_READY")) yield* Deferred.succeed(ready, undefined)
              yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))
              const observed = plain(text.value)
              console.log(
                "C6 PTY observed",
                item.name,
                JSON.stringify({
                  flags: yield* Effect.promise(() => Bun.file(output).json()),
                  raw: text.value,
                  output: observed,
                }),
              )
              const report = `C6_REVISION ${revision.stdout.toString().trim()}\nC6_STDERR ""\nC6_STATUS 0\nC6_BUILD ${item.build}\nC6_READY`
              expect(observed).toBe(report)
              expect(plain(`${text.value}\nwarning: BUN_OPTIONS probe`)).not.toBe(report)
            }
            if (site === "persistent") {
              const pty = yield* PersistentPty.Service
              yield* Effect.addFinalizer(() => pty.shutdown().pipe(Effect.ignore))
              yield* pty.create(SessionSchema.ID.make("ses_c6"), {
                command: process.execPath,
                args: ["--no-env-file", "-e", code],
                cwd: tmp.path,
                title: "C6 probe",
                env: {},
              })
            }
            yield* Effect.promise(() => Bun.file(output).exists()).pipe(
              Effect.repeat({ while: (exists) => !exists, schedule: Schedule.spaced("10 millis") }),
              Effect.timeout("5 seconds"),
            )
            expect(yield* Effect.promise(() => Bun.file(output).json())).toEqual([...expected, item.build])
          }).pipe(
            Effect.provide(
              AppNodeBuilder.build(
                LayerNode.group([Shell.node, Pty.node, PersistentPty.node, SessionEnvironment.node]),
                [
                  Location.node.replace(tempLocationLayer),
                  Global.node.replace(tempGlobalLayer),
                  Config.node.replace(Config.testLayer()),
                  Environment.node.replace(hostEnvironmentLayer),
                ],
              ),
            ),
          )
        }),
      ),
    )
  }
}

for (const declared of [false, true]) {
  it.live(`C6 local MCP ${declared ? "declared" : "inherited"} flags and conditional package resolution`, () =>
    withEnv({ BUN_OPTIONS: flags, OPENCODE_ACF_RUNTIME_BUN_OPTIONS: flags }, () =>
      Effect.gen(function* () {
        const result = yield* Deferred.make<unknown, Error>()
        const tmp = yield* tmpdirScoped()
        yield* Effect.promise(async () => {
          await Bun.write(
            path.join(tmp.path, "node_modules/cp091-probe/package.json"),
            JSON.stringify({ exports: { browser: "./browser.js", default: "./node.js" } }),
          )
          await Bun.write(path.join(tmp.path, "node_modules/cp091-probe/browser.js"), 'export default "browser"')
          await Bun.write(path.join(tmp.path, "node_modules/cp091-probe/node.js"), 'export default "node"')
        })
        const transport = yield* McpStdio.make({
          server: "C6",
          command: process.execPath,
          cwd: tmp.path,
          environment: declared ? { BUN_OPTIONS: flags } : {},
          args: [
            "--no-env-file",
            "-e",
            `console.log(JSON.stringify({jsonrpc:"2.0", method:"probe", params:{value:[...${read}, (await import("cp091-probe")).default]}})); process.stdin.resume()`,
          ],
        })
        transport.onmessage = (message) => {
          if ("params" in message) Deferred.doneUnsafe(result, Effect.succeed(message.params?.value))
        }
        transport.onerror = (error) => Deferred.doneUnsafe(result, Effect.fail(error))
        yield* Effect.promise(() => transport.start())
        expect(yield* Deferred.await(result).pipe(Effect.timeout("5 seconds"))).toEqual(
          declared ? [flags, null, "browser"] : [null, null, "node"],
        )
        yield* Effect.promise(() => transport.close())
      }).pipe(Effect.provide(hostEnvironmentLayer)),
    ),
  )
}

it.live("C6 workspace MCP input contains only declared environment", () =>
  withEnv({ BUN_OPTIONS: flags, OPENCODE_ACF_RUNTIME_BUN_OPTIONS: flags, CP091_HOST_ONLY: "host" }, () =>
    Effect.gen(function* () {
      const spawns: ChildProcess.Command[] = []
      const transport = yield* McpStdio.make({
        server: "workspace",
        command: "unused",
        args: [],
        cwd: "/workspace",
        environment: { DECLARED: "only", BUN_OPTIONS: "workspace flags" },
      }).pipe(
        Effect.provideService(Environment.Service, {
          files: Environment.makeFiles(Environment.makeMemoryDriver()),
          spawner: ChildProcessSpawner.make((command) => {
            spawns.push(command)
            return EnvironmentUnavailable.spawner.spawn(command)
          }),
        }),
      )
      yield* Effect.promise(() => transport.start().catch(() => undefined))
      expect(spawns).toHaveLength(1)
      const command = spawns[0]
      if (!command || !ChildProcess.isStandardCommand(command)) throw new Error("Expected a standard command")
      expect(command.options.env).toEqual({ DECLARED: "only", BUN_OPTIONS: "workspace flags" })
      expect(command.options.extendEnv).toBe(true)
      yield* Effect.promise(() => transport.close())
    }),
  ),
)
