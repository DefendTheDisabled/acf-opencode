import { NodeFileSystem } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { Service } from "../src/effect/service"
import { ensure } from "../src/promise/service"
import { serviceFixture } from "./fixture/service-fixture"
import { accelerate } from "./fixture/service-timing"

// ACF: a spawned service's stderr reaches a file that outlives the client that started it, and capturing it never
// stops a service from starting.

const clients = [
  { name: "Promise", ensure: accelerate(ensure) },
  {
    name: "Effect",
    ensure: (options: Parameters<typeof ensure>[0]) =>
      Effect.runPromise(accelerate(Service.ensure)(options ?? {}).pipe(Effect.provide(NodeFileSystem.layer))),
  },
]

for (const client of clients) {
  test(`${client.name} sends a spawned service's later stderr to the output file`, async () => {
    await using fixture = await serviceFixture()
    const output = join(fixture.directory, "log", "service-output.log")
    const endpoint = await client.ensure({
      file: fixture.registration,
      command: fixture.command("stderr-later"),
      output,
    })
    fixture.track((await Bun.file(fixture.registration).json()).pid)

    const deadline = Date.now() + 3_000
    while (
      !(
        await Bun.file(output)
          .text()
          .catch(() => "")
      ).includes("late service warning")
    ) {
      if (Date.now() > deadline) throw new Error("the service's stderr never reached the output file")
      await Bun.sleep(20)
    }
    const text = await Bun.file(output).text()
    // The header names the processes; the command line, which can carry configuration, is left out.
    expect(text).toMatch(/^--- \S+ service PID \d+ started by PID \d+\r?\n/)
    expect(text).not.toContain("stderr-later")
    expect(endpoint.url.length).toBeGreaterThan(0)
  })

  test(`${client.name} still starts a service when its output file cannot be opened`, async () => {
    await using fixture = await serviceFixture()
    // A directory where the file belongs: opening it fails, and the attempt falls back to the pipe.
    const output = join(fixture.directory, "service-output.log")
    mkdirSync(output)
    const error = await client
      .ensure({ file: fixture.registration, command: fixture.command("stderr-failed"), output })
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw error
    expect(error.message).toContain("actionable startup failure")
  })

  test(`${client.name} quotes only the end of what a failed start wrote`, async () => {
    await using fixture = await serviceFixture()
    const output = join(fixture.directory, "service-output.log")
    await Bun.write(output, "earlier attempt\n".repeat(200_000))
    const error = await client
      .ensure({ file: fixture.registration, command: fixture.command("stderr-failed"), output })
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw error
    expect(error.message).toContain("actionable startup failure")
    expect(error.message).not.toContain("earlier attempt")
    expect(error.message.length).toBeLessThan(9_000)
  })

  test(`${client.name} quotes a failed start from the output file`, async () => {
    await using fixture = await serviceFixture()
    const output = join(fixture.directory, "service-output.log")
    const error = await client
      .ensure({ file: fixture.registration, command: fixture.command("stderr-failed"), output })
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Error)
    if (!(error instanceof Error)) throw error
    expect(error.message).toContain("actionable startup failure")
    expect(await Bun.file(output).text()).toContain("actionable startup failure")
  })
}
