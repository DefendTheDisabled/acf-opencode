import { expect, test } from "bun:test"
import path from "node:path"
import { warningTags } from "../../src/util/process-warnings"
import { tmpdir } from "../fixture/fixture"

// While the TUI draws, a printed process warning paints over the screen (the v2 real-provider check saw a
// MaxListenersExceededWarning that way). The warning must reach the log instead of stderr, other observers keep
// receiving it, and printing must come back once the TUI lets the terminal go, also after a second run in the same
// process. Run in a child process: the printer under test is the runtime's own.
test("process warnings go to the log while routed, and to stderr again once restored", async () => {
  await using tmp = await tmpdir()
  const script = path.join(tmp.path, "probe.ts")
  const module = path.join(import.meta.dir, "../../src/util/process-warnings.ts")
  await Bun.write(
    script,
    [
      `import { EventEmitter } from "node:events"`,
      `import { routeProcessWarnings, warningTags } from ${JSON.stringify(module)}`,
      `const tick = () => new Promise((resolve) => setTimeout(resolve, 20))`,
      `process.on("warning", (warning) => console.log("observer " + warning.name))`,
      `const first = routeProcessWarnings((warning) => console.log("logged " + JSON.stringify(warningTags(warning))))`,
      `const emitter = new EventEmitter()`,
      `emitter.setMaxListeners(1)`,
      `emitter.on("resize", () => {})`,
      `emitter.on("resize", () => {})`,
      `await tick()`,
      `first()`,
      `const second = routeProcessWarnings(() => console.log("logged second"))`,
      `process.emitWarning("routed in the second run")`,
      `await tick()`,
      `second()`,
      `process.emitWarning("printed after restore")`,
      `await tick()`,
    ].join("\n"),
  )
  const child = Bun.spawn([process.execPath, "--no-env-file", script], { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(exit).toBe(0)
  const lines = stdout.trim().split("\n")
  expect(lines.filter((line) => line.startsWith("observer "))).toEqual([
    "observer MaxListenersExceededWarning",
    "observer Warning",
    "observer Warning",
  ])
  const logged = lines.filter((line) => line.startsWith("logged "))
  expect(logged).toHaveLength(2)
  const tags = JSON.parse(logged[0].slice("logged ".length)) as Record<string, unknown>
  expect(tags.name).toBe("MaxListenersExceededWarning")
  expect(tags.type).toBe("resize")
  expect(tags.count).toBe(2)
  expect(typeof tags.stack).toBe("string")
  expect(logged[1]).toBe("logged second")
  expect(stderr).not.toContain("MaxListenersExceededWarning")
  expect(stderr).not.toContain("routed in the second run")
  expect(stderr.split("printed after restore").length - 1).toBe(1)
})

test("a logged warning keeps its scalar diagnostics and stack, not the emitter", () => {
  const warning = Object.assign(new Error("Possible EventEmitter memory leak detected."), {
    name: "MaxListenersExceededWarning",
    code: "DEP0001",
    type: Symbol("resize"),
    count: 16,
    emitter: { large: "object" },
  })
  const tags = warningTags(warning)
  expect(tags).toMatchObject({
    name: "MaxListenersExceededWarning",
    message: "Possible EventEmitter memory leak detected.",
    code: "DEP0001",
    type: "Symbol(resize)",
    count: 16,
  })
  expect(tags.stack).toBe(warning.stack)
  expect("emitter" in tags).toBe(false)
  expect("detail" in tags).toBe(false)
})
