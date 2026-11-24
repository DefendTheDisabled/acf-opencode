import { test } from "bun:test"
import path from "node:path"

// ACF CP-ocp-104 2.1: Home binds the `--prompt` start-up message once per process (`once` in routes/home.tsx,
// upstream's), and `bun test` runs a package's files in one process, where app-lifecycle.test.tsx's home case binds it
// first. Each file below needs a process whose Home has not bound it yet, so each runs here in a `bun test` of its own.
// They are named *.case.tsx so the package run does not load them as well. Run one alone with
// `bun test --timeout 30000 ./test/<name>.case.tsx`.
const files = ["launch-prompt-origin", "launch-prompt-moved", "launch-prompt-continue", "launch-prompt-mixed"]

test.each(files)(
  "%s.case.tsx passes in its own process",
  async (name) => {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "test", "--timeout", "30000", `./test/${name}.case.tsx`],
      { cwd: path.join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    )
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const output = (stdout + stderr).replace(/\x1b\[[0-9;]*m/g, "")
    const count = (kind: string) => Number(output.match(new RegExp(`^\\s*(\\d+) ${kind}$`, "m"))?.[1] ?? 0)
    // A run that found no test, or skipped them all, is not a pass.
    if (exit === 0 && count("pass") > 0 && count("fail") === 0) return
    throw new Error(
      `${name}.case.tsx in its own process: exit ${exit}, ${count("pass")} pass, ${count("fail")} fail\n${output.slice(-6000)}`,
    )
  },
  180_000,
)
