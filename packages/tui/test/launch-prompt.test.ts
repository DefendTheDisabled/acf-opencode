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
    // The child keeps this run's environment, the test temp folder its preload already set up included.
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "--no-install", "test", "--timeout", "30000", `./test/${name}.case.tsx`],
      { cwd: path.join(import.meta.dir, ".."), env: process.env, stdout: "pipe", stderr: "pipe" },
    )
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "")
    // Bun ends stderr with the file's counts; a test's own output can print anything, so only those count. A run that
    // found no test, skipped them all or stopped before its summary is not a pass.
    const count = (kind: string) =>
      Array.from(plain(stderr).matchAll(new RegExp(`^\\s*(\\d+) ${kind}$`, "gm"))).at(-1)?.[1]
    if (exit === 0 && Number(count("pass") ?? 0) > 0 && count("fail") === "0") return
    throw new Error(
      `${name}.case.tsx in its own process: exit ${exit}, ${count("pass") ?? "no"} pass, ${count("fail") ?? "no"} fail\n${plain(stdout + stderr).slice(-6000)}`,
    )
  },
  180_000,
)
