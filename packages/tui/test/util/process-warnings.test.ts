import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

// While the TUI draws, a printed process warning paints over the screen (the v2 real-account check saw a
// MaxListenersExceededWarning that way). The warning must reach the log instead of stderr, and printing must
// come back once the TUI lets the terminal go. Run in a child process: the printer under test is the runtime's own.
test("process warnings go to the log while routed, and to stderr again once restored", async () => {
  await using tmp = await tmpdir()
  const script = path.join(tmp.path, "probe.ts")
  const module = path.join(import.meta.dir, "../../src/util/process-warnings.ts")
  await Bun.write(
    script,
    [
      `import { EventEmitter } from "node:events"`,
      `import { routeProcessWarnings } from ${JSON.stringify(module)}`,
      `const restore = routeProcessWarnings((warning) => console.log("logged " + warning.name))`,
      `const emitter = new EventEmitter()`,
      `emitter.setMaxListeners(1)`,
      `emitter.on("resize", () => {})`,
      `emitter.on("resize", () => {})`,
      `await new Promise((resolve) => setTimeout(resolve, 20))`,
      `restore()`,
      `process.emitWarning("printed after restore")`,
      `await new Promise((resolve) => setTimeout(resolve, 20))`,
    ].join("\n"),
  )
  const child = Bun.spawn([process.execPath, "--no-env-file", script], { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(exit).toBe(0)
  expect(stdout).toBe("logged MaxListenersExceededWarning\n")
  expect(stderr).not.toContain("MaxListenersExceededWarning")
  expect(stderr).toContain("printed after restore")
})
