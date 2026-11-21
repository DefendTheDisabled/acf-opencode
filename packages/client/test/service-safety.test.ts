import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { writeFile } from "node:fs/promises"
import { Service } from "../src/effect/service"
import { ensure, stop, type EnsureOptions } from "../src/promise/service"
import type { EnsureTiming } from "../src/service-timing"
import { serviceFixture } from "./fixture/service-fixture"
import { accelerate } from "./fixture/service-timing"

// ACF: an implicit connection starts a competitor only where nothing is registered or nothing listens, and replaces a
// version-mismatched owner only once it is settled, is still the generation that was probed, and still answers.

const clients = [
  {
    name: "Promise",
    ensure: (options: EnsureOptions, overrides: Partial<EnsureTiming> = {}) => accelerate(ensure, overrides)(options),
    stop: (file: string) => stop({ file }),
  },
  {
    name: "Effect",
    ensure: (options: EnsureOptions, overrides: Partial<EnsureTiming> = {}) =>
      Effect.runPromise(accelerate(Service.ensure, overrides)(options).pipe(Effect.provide(NodeFileSystem.layer))),
    stop: (file: string) => Effect.runPromise(Service.stop({ file }).pipe(Effect.provide(NodeFileSystem.layer))),
  },
]

// A registration file that exists but is not a registration: not JSON, and JSON of the wrong shape.
const unreadable = [
  { name: "that is not JSON", text: '{"url": "http://127.0.0.1:' },
  { name: "of the wrong shape", text: JSON.stringify({ url: 7, pid: "4242" }) },
]

const quick = { promiseTimeout: 1_200 }

for (const client of clients) {
  test(`${client.name}: an owner that answers without confirming itself is waited on, not competed with`, async () => {
    await using fixture = await serviceFixture()
    const owner = fixture.spawn("unauthorized")
    await fixture.waitForFile()
    const registration = await Bun.file(fixture.registration).text()
    const options = { file: fixture.registration, version: "test", command: fixture.command("record-start") }

    const error = await client.ensure(options, quick).catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw error
    expect(error.message).toContain("could not be confirmed")
    expect(error.message).toContain("answered HTTP 401")
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
    expect(await Bun.file(fixture.registration).text()).toBe(registration)
    expect(owner.exitCode).toBe(null)

    // Once it answers as itself it is reused.
    await writeFile(fixture.registration + ".release", "")
    expect((await client.ensure(options, quick)).url).toBe(JSON.parse(registration).url)
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
  })

  test(`${client.name}: an address answering as another process is waited on, not competed with`, async () => {
    await using fixture = await serviceFixture()
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ version: "test", pid: process.pid, urls: [], paths: { tmp: "" } }),
    })
    const registration = JSON.stringify({ id: "other", version: "test", url: server.url.toString(), pid: 4242 })
    await Bun.write(fixture.registration, registration)

    const error = await client
      .ensure({ file: fixture.registration, version: "test", command: fixture.command("record-start") }, quick)
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw error
    expect(error.message).toContain(`answered as PID ${process.pid}`)
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
    expect(await Bun.file(fixture.registration).text()).toBe(registration)
  })

  test(`${client.name}: an address nothing listens on is free for a new service`, async () => {
    await using fixture = await serviceFixture()
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
    const url = closed.url.toString()
    await closed.stop(true)
    await Bun.write(fixture.registration, JSON.stringify({ id: "gone", version: "test", url, pid: 4242 }))

    const error = await client
      .ensure({ file: fixture.registration, version: "test", command: fixture.command("record-start") }, quick)
      .catch((error: unknown) => error)

    expect(String(error)).toContain("exited with code 1")
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(true)
  })

  test(`${client.name}: a version-mismatched owner still starting is left to finish, then replaced`, async () => {
    await using fixture = await serviceFixture()
    const old = fixture.spawn("old-starting")
    await fixture.waitForFile()
    const pending = client.ensure({ file: fixture.registration, version: "test", command: fixture.command("ready") })

    await fixture.waitForFile(fixture.registration + ".status-request")
    await Bun.sleep(300)
    expect(old.exitCode).toBe(null)

    await writeFile(fixture.registration + ".release", "")
    const endpoint = await pending
    const replacement = await Bun.file(fixture.registration).json()
    fixture.track(replacement.pid)

    await old.exited
    expect(replacement.version).toBe("test")
    expect(endpoint.url).toBe(replacement.url)
  })

  test(`${client.name}: replaces only the generation it probed`, async () => {
    await using fixture = await serviceFixture()
    await using other = await serviceFixture()
    const current = other.spawn("ready")
    await other.waitForFile()
    const old = fixture.spawn("rewrite-on-probe", other.registration)
    await fixture.waitForFile()

    const endpoint = await client.ensure({
      file: fixture.registration,
      version: "test",
      command: fixture.command("record-start"),
    })

    // The old owner pointed the registration at the current service as it was probed. The current service is reused;
    // neither is stopped on the strength of the old one's probe.
    expect(endpoint.url).toBe((await Bun.file(other.registration).json()).url)
    expect(current.exitCode).toBe(null)
    expect(old.exitCode).toBe(null)
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
  })

  test(`${client.name}: an owner that stops answering while it hands off its terminals is left running`, async () => {
    await using fixture = await serviceFixture()
    const owner = fixture.spawn("handoff-stall")
    await fixture.waitForFile()

    const error = await client
      .ensure({ file: fixture.registration, version: "test", command: fixture.command("record-start") }, quick)
      .catch((error: unknown) => error)

    expect(await Bun.file(fixture.registration + ".prepared").exists()).toBe(true)
    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw error
    expect(error.message).toContain("was left running")
    expect(owner.exitCode).toBe(null)
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
  })

  test(`${client.name}: an owner that stops being ready while it hands off its terminals is left running`, async () => {
    await using fixture = await serviceFixture()
    const owner = fixture.spawn("handoff-starting")
    await fixture.waitForFile()

    const error = await client
      .ensure({ file: fixture.registration, version: "test", command: fixture.command("record-start") }, quick)
      .catch((error: unknown) => error)

    // It answered ready, so the handoff ran; it then answered 503, which no longer warrants replacing it.
    expect(await Bun.file(fixture.registration + ".prepared").exists()).toBe(true)
    expect(await Bun.file(fixture.registration + ".requests").exists()).toBe(true)
    expect(error).toBeInstanceOf(Error)
    expect(owner.exitCode).toBe(null)
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
  })

  test(`${client.name}: an owner whose credential changes during the handoff is not signalled`, async () => {
    await using fixture = await serviceFixture()
    const owner = fixture.spawn("handoff-rekey")
    await fixture.waitForFile()

    const error = await client
      .ensure({ file: fixture.registration, version: "test", command: fixture.command("record-start") }, quick)
      .catch((error: unknown) => error)

    // The handoff, and every probe after it, rewrote the registration's password, so the checked binding never stood
    // when the signal would go.
    expect(await Bun.file(fixture.registration + ".prepared").exists()).toBe(true)
    expect((await Bun.file(fixture.registration).json()).password).toStartWith("rotated-")
    expect(error).toBeInstanceOf(Error)
    expect(owner.exitCode).toBe(null)
  })

  test(`${client.name}: a redirect from the registered address is not taken for a free address`, async () => {
    await using fixture = await serviceFixture()
    const owner = fixture.spawn("redirect")
    await fixture.waitForFile()

    const error = await client
      .ensure({ file: fixture.registration, version: "test", command: fixture.command("record-start") }, quick)
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw error
    expect(error.message).toContain("could not be confirmed")
    expect(error.message).toContain("answered HTTP 302")
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
    expect(owner.exitCode).toBe(null)
  })

  test(`${client.name}: an owner whose registration changes during the last health probe is not signalled`, async () => {
    await using fixture = await serviceFixture()
    const owner = fixture.spawn("probe-rekey")
    await fixture.waitForFile()

    const error = await client
      .ensure({ file: fixture.registration, version: "test", command: fixture.command("record-start") }, quick)
      .catch((error: unknown) => error)

    // The handoff left the registration as checked; the probe after it rewrote the password. Checked before that
    // probe, the old binding would have been signalled on the strength of an answer the registration no longer backs.
    expect(await Bun.file(fixture.registration + ".prepared").exists()).toBe(true)
    expect((await Bun.file(fixture.registration).json()).password).toStartWith("rotated-")
    expect(error).toBeInstanceOf(Error)
    expect(owner.exitCode).toBe(null)
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
  })

  for (const file of unreadable) {
    test(`${client.name}: a registration ${file.name} is not taken for absence while a service may run`, async () => {
      await using fixture = await serviceFixture()
      const owner = fixture.spawn("ready")
      await fixture.waitForFile()
      await Bun.write(fixture.registration, file.text)

      const error = await client
        .ensure({ file: fixture.registration, version: "test", command: fixture.command("record-start") }, quick)
        .catch((error: unknown) => error)

      expect(error).toBeInstanceOf(Error)
      if (!(error instanceof Error)) throw error
      expect(error.message).toContain("exists but could not be read")
      expect(error.message).toContain("delete that file")
      expect(await Bun.file(fixture.registration + ".started").exists()).toBe(false)
      expect(await Bun.file(fixture.registration).text()).toBe(file.text)
      expect(owner.exitCode).toBe(null)

      // A stop does not act on it either: nothing is signalled and the file stays as it is.
      const stopped = await client.stop(fixture.registration).catch((error: unknown) => error)
      expect(String(stopped)).toContain("exists but could not be read")
      expect(await Bun.file(fixture.registration).text()).toBe(file.text)
      expect(owner.exitCode).toBe(null)
    })
  }

  test(`${client.name}: control: a missing registration is free for a new service`, async () => {
    await using fixture = await serviceFixture()

    const error = await client
      .ensure({ file: fixture.registration, version: "test", command: fixture.command("record-start") }, quick)
      .catch((error: unknown) => error)

    expect(String(error)).toContain("exited with code 1")
    expect(await Bun.file(fixture.registration + ".started").exists()).toBe(true)
  })
}
