import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { Effect } from "effect"
import { Service } from "../src/effect/service"
import { stop } from "../src/promise/service"
import { listeners, lsofListeners, running, windowsListeners } from "../src/service-owner"
import { serviceFixture } from "./fixture/service-fixture"
import { accelerate, waitForExit } from "./fixture/service-timing"

// ACF: a deliberate stop signals the registered PID only when the operating system shows it listening on the
// registered port.

const netstat = [
  "",
  "Active Connections",
  "",
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1234",
  "  TCP    127.0.0.1:28896        0.0.0.0:0              ABHÖREN         39140",
  "  TCP    127.0.0.1:28896        127.0.0.1:51000        ESTABLISHED     39140",
  "  TCP    127.0.0.1:51000        127.0.0.1:28896        ESTABLISHED     42016",
  "  TCP    [::1]:4096             [::]:0                 LISTENING       77",
  "  TCP    [::]:4096              [::]:0                 LISTENING       78",
  "  UDP    0.0.0.0:4096           *:*                                    79",
].join("\r\n")

test("reads every listening row whatever the state column's language", () => {
  expect(windowsListeners(netstat, 28896)).toEqual([39140])
  // Two processes can listen on one port on different addresses; a stop needs the registered PID among them.
  expect(windowsListeners(netstat, 4096)).toEqual([77, 78])
  // A connected port is not a listener, and an unknown port has none.
  expect(windowsListeners(netstat, 51000)).toEqual([])
  expect(windowsListeners(netstat, 9)).toEqual([])
})

test("counts a listener only on the registered host, or a wildcard of the same address family", () => {
  const rows = [
    "  TCP    127.0.0.1:4096         0.0.0.0:0              LISTENING       10",
    "  TCP    192.168.1.5:4096       0.0.0.0:0              LISTENING       11",
    "  TCP    0.0.0.0:4096           0.0.0.0:0              LISTENING       12",
    "  TCP    [::1]:4096             [::]:0                 LISTENING       13",
    "  TCP    [::]:4096              [::]:0                 LISTENING       14",
  ].join("\r\n")
  // An IPv4 socket does not own an IPv6 endpoint, nor the reverse.
  expect(windowsListeners(rows, 4096, "127.0.0.1")).toEqual([10, 12])
  expect(windowsListeners(rows, 4096, "[::1]")).toEqual([13, 14])
  expect(windowsListeners(rows, 4096, "localhost")).toEqual([10, 12, 13, 14])
  // Another interface's listener on the same port number is not the registered service.
  expect(windowsListeners(rows, 4096, "192.168.1.5")).toEqual([11, 12])

  const lsof = [
    ...["p10", "f3", "tIPv4", "n127.0.0.1:4096"],
    ...["p11", "f4", "tIPv4", "n192.168.1.5:4096"],
    ...["p12", "f5", "tIPv6", "n*:4096"],
    ...["p15", "f6", "tIPv4", "n*:4096"],
    // a wildcard whose family lsof did not give serves nothing
    ...["p16", "f7", "n*:4096"],
    "",
  ].join("\n")
  expect(lsofListeners(lsof, 4096, "127.0.0.1")).toEqual([10, 15])
  expect(lsofListeners(lsof, 4096, "::1")).toEqual([12])
  expect(lsofListeners(lsof, 4096, "localhost")).toEqual([10, 12, 15])
  expect(lsofListeners(lsof, 4096)).toEqual([10, 11, 12, 15, 16])
  expect(lsofListeners(lsof, 5000, "127.0.0.1")).toEqual([])
})

test("cannot name a listener for a host that is neither an address nor localhost", async () => {
  expect(await listeners("http://opencode.invalid:4096")).toBeNull()
})

test("names this process as the listener of its own server, and nothing once it stops", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
  const url = server.url.toString()
  expect(await listeners(url)).toEqual([process.pid])
  await server.stop(true)
  expect(await listeners(url)).toEqual([])
})

test("a process this user may not signal still counts as running", () => {
  expect(running(process.pid)).toBe(true)
  // Windows' System process and init answer EPERM to an unprivileged signal check.
  expect(running(process.platform === "win32" ? 4 : 1)).toBe(true)
  const exited = Bun.spawnSync([process.execPath, "-e", ""])
  expect(running(exited.pid)).toBe(false)
})

const clients = [
  { name: "Promise", stop: accelerate(stop) },
  {
    name: "Effect",
    stop: (options: { file: string }) =>
      Effect.runPromise(accelerate(Service.stop)(options).pipe(Effect.provide(NodeFileSystem.layer))),
  },
]

for (const client of clients) {
  test(`${client.name} stop refuses a registration whose PID does not own the registered port`, async () => {
    await using fixture = await serviceFixture()
    const bystander = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore" })
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
    try {
      const registration = JSON.stringify({ id: "x", version: "test", url: server.url.toString(), pid: bystander.pid })
      await Bun.write(fixture.registration, registration)

      const error = await client.stop({ file: fixture.registration }).catch((error: unknown) => error)

      expect(error).toBeInstanceOf(Error)
      if (!(error instanceof Error)) throw error
      expect(error.message).toContain("nothing was stopped")
      expect(bystander.exitCode).toBe(null)
      expect(await Bun.file(fixture.registration).text()).toBe(registration)
    } finally {
      await server.stop(true)
      bystander.kill()
      await bystander.exited
    }
  })

  test(`${client.name} stop leaves a stale registration in place without signalling its PID`, async () => {
    await using fixture = await serviceFixture()
    const bystander = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore" })
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
    const url = server.url.toString()
    await server.stop(true)
    try {
      const registration = JSON.stringify({ id: "x", version: "test", url, pid: bystander.pid })
      await Bun.write(fixture.registration, registration)

      await client.stop({ file: fixture.registration })

      // Deleting it could delete a newer registration written meanwhile, which makes that service shut down; the next
      // service to start replaces it instead.
      expect(bystander.exitCode).toBe(null)
      expect(await Bun.file(fixture.registration).text()).toBe(registration)
    } finally {
      bystander.kill()
      await bystander.exited
    }
  })

  test(`${client.name} stop refuses, naming the PID, when the listener lookup is unavailable`, async () => {
    await using fixture = await serviceFixture()
    const service = fixture.spawn("ready")
    await fixture.waitForFile()
    const registration = await Bun.file(fixture.registration).text()
    // With PATH naming only an empty folder the lookup tool (netstat or lsof) cannot be found, as on a system that
    // lacks it. An empty PATH would not do: on Linux, Bun then searches a default path and finds lsof.
    const empty = join(fixture.directory, "no-tools")
    await mkdir(empty)
    const path = process.env["PATH"]
    process.env["PATH"] = empty
    const error = await client
      .stop({ file: fixture.registration })
      .catch((error: unknown) => error)
      .finally(() => {
        process.env["PATH"] = path
      })

    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw error
    expect(error.message).toContain(`(PID ${service.pid}) was not stopped`)
    expect(error.message).toContain("process tools")
    expect(service.exitCode).toBe(null)
    expect(await Bun.file(fixture.registration).text()).toBe(registration)
  })

  test(`${client.name} stop still ends the service that owns its registered port`, async () => {
    await using fixture = await serviceFixture()
    const service = fixture.spawn("ready")
    await fixture.waitForFile()

    await client.stop({ file: fixture.registration })

    await waitForExit(service.pid)
    expect(await Bun.file(fixture.registration).exists()).toBe(false)
  })
}
