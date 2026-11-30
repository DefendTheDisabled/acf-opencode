import { NodeServices } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { expect, test } from "bun:test"
import { refuse } from "@opencode/client/effect/service"
import { Cause, Effect, Exit, FileSystem } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { refusalReport } from "../src/refusal"
import { ServiceConfig } from "../src/services/service-config"
import { OPENCODE_VERSION } from "../src/version"
import { it } from "../../core/test/lib/effect"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

it.live("missing service.json returns an empty config and initializes cleanly on first write", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-service-config-missing-" })
    const config = path.join(root, "config")
    const state = path.join(root, "state")

    yield* Effect.gen(function* () {
      expect(yield* ServiceConfig.read()).toEqual({})
      const created = yield* ServiceConfig.password()
      yield* ServiceConfig.set("port", "4321")
      expect(yield* ServiceConfig.read()).toEqual({ password: created, port: 4321 })
    }).pipe(Effect.provideService(Global.Service, Global.make({ config, state })))
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.live("corrupt or unreadable service.json fails cleanly and is never overwritten", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-service-config-corrupt-" })
    const config = path.join(root, "config")
    const state = path.join(root, "state")
    const file = path.join(config, ServiceConfig.filename())
    const registration = path.join(state, ServiceConfig.filename())
    yield* fs.makeDirectory(config)
    yield* fs.makeDirectory(state)

    const registered = JSON.stringify({ id: "keep-running", url: "http://127.0.0.1:9", pid: 2_147_483_647 })
    yield* fs.writeFileString(registration, registered)

    yield* Effect.gen(function* () {
      const samples = [
        '{"hostname":"0.0.0.0","port":"4096","password":"keep-me","env":{"KEEP":"1"}}\n',
        '{"port": 4096,',
        '{"remote":true,"port":"4096","password":"keep-me"}',
      ]

      yield* Effect.forEach(samples, (raw) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(file, raw)
          const error = yield* ServiceConfig.read().pipe(Effect.flip)
          expect(error).toBeInstanceOf(ServiceConfig.InvalidError)
          expect(error.message).toContain(file)

          yield* Effect.forEach(
            [
              ServiceConfig.password(),
              ServiceConfig.set("port", "4097"),
              ServiceConfig.set("remote", "true"),
              ServiceConfig.unset("port"),
            ],
            (write) =>
              Effect.gen(function* () {
                expect(yield* write.pipe(Effect.flip)).toBeInstanceOf(ServiceConfig.InvalidError)
                expect(yield* fs.readFileString(file)).toBe(raw)
                expect(yield* fs.readFileString(registration)).toBe(registered)
              }),
          )
        }),
      )

      yield* fs.remove(file)
      yield* fs.makeDirectory(file)
      expect(yield* ServiceConfig.set("port", "4097").pipe(Effect.flip)).toMatchObject({ _tag: "PlatformError" })
      expect((yield* fs.stat(file)).type).toBe("Directory")
    }).pipe(Effect.provideService(Global.Service, Global.make({ config, state })))
  }).pipe(Effect.provide(NodeServices.layer)),
)

test("CLI refuses to overwrite an invalid service.json on serve --service while status and stop still work", async () => {
  await using root = await tmpdir()
  const file = path.join(root.path, "config", ServiceConfig.filename())
  const registration = path.join(root.path, "state", "opencode", ServiceConfig.filename())
  const raw = '{"hostname":"127.0.0.1","port":"4096","password":"keep-me","env":{"KEEP":"1"}}\n'
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.mkdir(path.dirname(registration), { recursive: true })
  await fs.writeFile(file, raw)

  const cli = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/index.ts"), ...args], {
      env: isolatedEnv(root.path),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode }
  }

  const serve = await cli("serve", "--service")
  expect(serve.exitCode).toBe(1)
  expect(serve.stderr).toContain(`Invalid service config at ${file}`)
  expect(serve.stderr).toContain('["port"]')
  expect(await Bun.file(file).text()).toBe(raw)
  expect(await Bun.file(registration).exists()).toBe(false)

  // ACF: V2-82 (6ae45b9728) stops only the registered PID, once the operating system shows it listening on the
  // registered address; a port owned by another process is refused and the registration kept. So the registered
  // service here is a real process serving its own address, not a fake in the test process under an unused PID.
  const owner = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ version: ${JSON.stringify(OPENCODE_VERSION)}, pid: process.pid, urls: [] }) }); console.log(server.url.origin); setInterval(() => {}, 1000)`,
    ],
    { stdout: "pipe", stderr: "ignore", windowsHide: true },
  )
  try {
    const reader = owner.stdout.getReader()
    const url = new TextDecoder().decode((await reader.read()).value).trim()
    reader.releaseLock()
    await fs.writeFile(registration, JSON.stringify({ id: "running", version: OPENCODE_VERSION, url, pid: owner.pid }))

    expect(await cli("service", "status")).toEqual({ stdout: url, stderr: "", exitCode: 0 })
    expect(await cli("service", "stop")).toEqual({ stdout: "", stderr: "", exitCode: 0 })
    expect(await Promise.race([owner.exited.then(() => "stopped"), Bun.sleep(3_000).then(() => "running")])).toBe(
      "stopped",
    )
    expect(await Bun.file(registration).exists()).toBe(false)
    expect(await Bun.file(file).text()).toBe(raw)
  } finally {
    owner.kill()
  }
}, 20_000)

// ACF (v2.4.3 merge review, round four): a direct `serve --service` refuses a registration file that exists but is not
// a registration, as a client's start and stop do, instead of taking the lookup's "no match" as leave to bind and
// register over it. The configured port is free in each case, so a start that skipped the check would bind, register
// and boot Core.
async function managed(root: string, registration?: string, configured?: number) {
  const port = configured ?? (await freePort())
  const config = path.join(root, "config", ServiceConfig.filename())
  const file = path.join(root, "state", "opencode", ServiceConfig.filename())
  await fs.mkdir(path.dirname(config), { recursive: true })
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(config, JSON.stringify({ hostname: "127.0.0.1", port }))
  if (registration !== undefined) await fs.writeFile(file, registration)
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/index.ts"), "serve", "--service"], {
    env: isolatedEnv(root),
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  return {
    port,
    file,
    child,
    // The exit code, or undefined if the process is still running after `timeout`.
    exit: (timeout: number) => Promise.race([child.exited, Bun.sleep(timeout).then(() => undefined)]),
    output: async () => (await output).join("\n"),
    listening: () =>
      fetch(`http://127.0.0.1:${port}/api/info`).then(
        () => true,
        () => false,
      ),
    async [Symbol.asyncDispose]() {
      child.kill()
      await child.exited
    },
  }
}

async function freePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port
  await probe.stop(true)
  if (port === undefined) throw new Error("Server did not bind a port")
  return port
}

for (const [name, registration] of [
  ["plain text", "not a registration\n"],
  [
    "a data: address",
    JSON.stringify({ id: "kept", version: OPENCODE_VERSION, url: "data:text/plain,service", pid: 2_147_483_647 }),
  ],
] as const)
  test(`serve --service refuses a registration file that is ${name}, binding nothing and leaving it`, async () => {
    await using root = await tmpdir()
    await using service = await managed(root.path, registration)
    const exitCode = await service.exit(15_000)
    const output = exitCode === undefined ? "still running after 15 s" : await service.output()
    // An ordinary failure, not a launcher-specific exit status.
    expect(exitCode, output).toBe(1)
    expect(output).toContain(`The background service registration ${service.file} exists but could not be read`)
    expect(output).toContain("delete that file")
    // A refusal, not a crash: the message alone, no stack frames.
    expect(frames(output)).toEqual([])
    expect(await Bun.file(service.file).text()).toBe(registration)
    expect(await service.listening()).toBe(false)
    // Core never opened its database.
    expect(await Bun.file(path.join(root.path, "opencode.db")).exists()).toBe(false)
  }, 30_000)

test("serve --service with no registration file starts and registers", async () => {
  await using root = await tmpdir()
  await using service = await managed(root.path)
  for (let attempt = 0; attempt < 400 && !(await Bun.file(service.file).exists()); attempt++) await Bun.sleep(50)
  const info = (await Bun.file(service.file).json()) as { url: string; pid: number }
  expect(info.pid).toBe(service.child.pid)
  expect(new URL(info.url).port).toBe(String(service.port))
  expect(await service.listening()).toBe(true)
  expect(await service.exit(0)).toBeUndefined()
}, 30_000)

test("serve --service defers to the service its registration names, as before", async () => {
  await using root = await tmpdir()
  const requests: string[] = []
  using incumbent = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname)
      return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
    },
  })
  const registration = JSON.stringify({
    id: "incumbent",
    version: OPENCODE_VERSION,
    url: `http://127.0.0.1:${incumbent.port}`,
    pid: process.pid,
    password: "incumbent",
  })
  await using service = await managed(root.path, registration, incumbent.port)
  const exitCode = await service.exit(15_000)
  expect(exitCode, exitCode === undefined ? "still running after 15 s" : await service.output()).toBe(0)
  expect(requests).toEqual(["/api/info"])
  expect(await Bun.file(service.file).text()).toBe(registration)
}, 30_000)

// ACF (v2.4.3 merge, fork lead's reading of the scratch launch): a known refusal says what to do, so the CLI prints
// its message alone and exits 1, as for any failure; a trace after it read as a crash. Any other failure keeps its
// trace. A stack frame is an indented "at" line ending in a source position (a schema issue's "at ["port"]" is not one).
function frames(text: string) {
  return text.split(/\r?\n/).filter((line) => /^\s+at\s.*:\d+:\d+\)?$/.test(line))
}

function command(root: string, ...args: string[]) {
  return commandWithin(20_000, root, ...args)
}

async function commandWithin(timeout: number, root: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/index.ts"), ...args], {
    env: isolatedEnv(root),
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const exitCode = await Promise.race([child.exited, Bun.sleep(timeout).then(() => undefined)])
  if (exitCode === undefined) child.kill()
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode }
}

test("an invalid service config is refused with its message alone by serve --service and service start", async () => {
  await using root = await tmpdir()
  const config = path.join(root.path, "config", ServiceConfig.filename())
  const raw = '{"port":"not-a-port"}'
  await fs.mkdir(path.dirname(config), { recursive: true })
  await fs.writeFile(config, raw)
  for (const args of [
    ["serve", "--service"],
    ["service", "start"],
  ]) {
    const result = await command(root.path, ...args)
    expect(result.exitCode, result.stderr).toBe(1)
    expect(result.stderr).toStartWith(`Invalid service config at ${config}: `)
    expect(result.stderr).toContain('["port"]')
    expect(frames(result.stderr)).toEqual([])
  }
  expect(await Bun.file(config).text()).toBe(raw)
  expect(await Bun.file(path.join(root.path, "state", "opencode", ServiceConfig.filename())).exists()).toBe(false)
}, 60_000)

test("an unusable registration is refused with its message alone by service stop", async () => {
  await using root = await tmpdir()
  const file = path.join(root.path, "state", "opencode", ServiceConfig.filename())
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "not a registration\n")
  const result = await command(root.path, "service", "stop")
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toStartWith(`The background service registration ${file} exists but could not be read`)
  expect(frames(result.stderr)).toEqual([])
  expect(await Bun.file(file).text()).toBe("not a registration\n")
}, 30_000)

test("serve --service reports its configured address held by another process with its message alone", async () => {
  await using root = await tmpdir()
  // Not a service and not registered: the start retries the bind for 15 s, then refuses, naming the port.
  using holder = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("not a service", { status: 404 }),
  })
  await using service = await managed(root.path, undefined, holder.port)
  const exitCode = await service.exit(30_000)
  const output = exitCode === undefined ? "still running after 30 s" : await service.output()
  expect(exitCode, output).toBe(1)
  expect(output).toContain(`Managed service port ${holder.port} on 127.0.0.1 is already in use by `)
  expect(output).toContain("opencode service set port <port>")
  expect(frames(output)).toEqual([])
  expect(await Bun.file(service.file).exists()).toBe(false)
}, 45_000)

test("service stop reports the registered address held by another PID with its message alone", async () => {
  await using root = await tmpdir()
  // The registered PID does not listen on its address; this test process does, so nothing may be signalled.
  using holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const url = `http://127.0.0.1:${holder.port}`
  const file = path.join(root.path, "state", "opencode", ServiceConfig.filename())
  const registration = JSON.stringify({ id: "elsewhere", version: OPENCODE_VERSION, url, pid: 2_147_483_647 })
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, registration)
  const result = await command(root.path, "service", "stop")
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toStartWith(
    `Port of ${url} belongs to PID ${process.pid}, not the registered service PID 2147483647; nothing was stopped.`,
  )
  expect(result.stderr).toContain("end it with your system's process tools")
  expect(frames(result.stderr)).toEqual([])
  expect(await Bun.file(file).text()).toBe(registration)
}, 30_000)

test("service setting and connection refusals print their message alone", async () => {
  await using root = await tmpdir()
  using locked = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // What the server answers a request without its password.
    fetch: () => Response.json({ _tag: "UnauthorizedError", message: "Unauthorized" }, { status: 401 }),
  })
  const url = `http://127.0.0.1:${locked.port}`
  for (const item of [
    { args: ["service", "set", "port", "70000"], message: "Port must be between 1 and 65535" },
    { args: ["service", "set", "disabled", "yes"], message: "Disabled must be true or false" },
    {
      args: ["service", "get", "nope"],
      message: "Unknown service config key: nope. Keys: disabled, remote, hostname, port, password, cors, env",
    },
    {
      args: ["debug", "config", "--server", url, "--standalone"],
      message: "--server and --standalone cannot be combined",
    },
    // The server answers 401: a password is required, or the one given was rejected.
    { args: ["debug", "config", "--server", url], message: `Server at ${url} ` },
  ]) {
    const result = await command(root.path, ...item.args)
    expect(result.exitCode, result.stderr).toBe(1)
    expect(result.stderr).toStartWith(item.message)
    expect(frames(result.stderr), result.stderr).toEqual([])
  }
  // Nothing was written: each refusal came before any change.
  expect(await Bun.file(path.join(root.path, "config", ServiceConfig.filename())).exists()).toBe(false)
}, 120_000)

// ACF (v2.4.3 merge): a refusal raised in a service a client started reaches the client as that service's startup
// failure, as in B: the client keeps its trace, and the tail of the service's output carries the refusal's message.
// Showing it plainly needs a channel from that one service process to its client (a post-merge item).
test("control: service start reports its service's refusal as a startup failure whose tail carries it", async () => {
  await using root = await tmpdir()
  // Not a service and not registered: each service process the client starts retries the bind for 15 s, then refuses.
  using holder = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("not a service", { status: 404 }),
  })
  const config = path.join(root.path, "config", ServiceConfig.filename())
  await fs.mkdir(path.dirname(config), { recursive: true })
  await fs.writeFile(config, JSON.stringify({ hostname: "127.0.0.1", port: holder.port }))
  const result = await commandWithin(90_000, root.path, "service", "start")
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).toContain("Server process exited with code 1")
  expect(result.stderr).toContain(`Managed service port ${holder.port} on 127.0.0.1 is already in use by `)
  // The client's own trace.
  expect(
    frames(result.stderr).some((line) => line.includes("cli.service.start")),
    result.stderr,
  ).toBe(true)
  expect(await Bun.file(path.join(root.path, "state", "opencode", ServiceConfig.filename())).exists()).toBe(false)
}, 120_000)

// ACF (v2.4.3 merge review): only a cause that is exactly one known refusal prints alone. A refusal beside another
// failure (a cleanup defect in the same scope) keeps the full trace, though Cause.squash picks the refusal.
test("the reporter prints a refusal alone only when the cause is that refusal and nothing else", async () => {
  const refused = () => refuse(new Error("Port 4096 is in use. Configure another port."))
  expect(refusalReport(Cause.fail(refused()))).toBe("Port 4096 is in use. Configure another port.\n")
  expect(refusalReport(Cause.die(refused()))).toBe("Port 4096 is in use. Configure another port.\n")
  expect(refusalReport(Cause.fail(new Error("unexpected")))).toBeUndefined()
  expect(refusalReport(Cause.fail("not an Error"))).toBeUndefined()
  expect(refusalReport(Cause.combine(Cause.fail(refused()), Cause.die(new Error("cleanup failed"))))).toBeUndefined()

  // The reviewer's case: a scoped command fails with a refusal and its cleanup fails too.
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.die(new Error("cleanup failed")))
        return yield* Effect.fail(refused())
      }),
    ),
  )
  if (!Exit.isFailure(exit)) throw new Error("the fixture should fail")
  expect(exit.cause.reasons.length).toBe(2)
  expect((Cause.squash(exit.cause) as Error).message).toBe("Port 4096 is in use. Configure another port.")
  expect(refusalReport(exit.cause)).toBeUndefined()
  expect(Cause.pretty(exit.cause)).toContain("cleanup failed")
})

test("control: a failure that is not a known refusal is still reported with its trace", async () => {
  await using root = await tmpdir()
  // The service config path is a folder: reading it fails, which is not a refusal this build names.
  await fs.mkdir(path.join(root.path, "config", ServiceConfig.filename()), { recursive: true })
  const result = await command(root.path, "serve", "--service")
  expect(result.exitCode, result.stderr).toBe(1)
  expect(result.stderr).not.toContain("Invalid service config")
  expect(frames(result.stderr).length, result.stderr).toBeGreaterThan(0)
  expect(await Bun.file(path.join(root.path, "state", "opencode", ServiceConfig.filename())).exists()).toBe(false)
}, 30_000)
