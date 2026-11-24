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
    // Bun ends stderr with the file's summary: its counts, then "Ran N tests across 1 file." on the last line. A test's
    // own output can print anything, so only the counts just above that footer count. A run that found no test,
    // skipped them all or stopped before Bun finished its report is not a pass. (A test file that forges Bun's whole
    // summary and then exits is not guarded against: these files are this repository's own.)
    const lines = plain(stderr).trimEnd().split(/\r?\n/)
    const footer = /^Ran \d+ tests? across 1 file\./.test(lines.at(-1) ?? "")
    const block = lines.slice(0, -1).reverse()
    const end = block.findIndex((line) => !/^\s*\d+ \S/.test(line))
    const counts = new Map(
      block
        .slice(0, end === -1 ? undefined : end)
        .flatMap((line) => Array.from(line.matchAll(/^\s*(\d+) (pass|skip|todo|fail|filtered out)$/g)))
        .map((match) => [match[2]!, Number(match[1])] as const),
    )
    if (exit === 0 && footer && (counts.get("pass") ?? 0) > 0 && counts.get("fail") === 0) return
    throw new Error(
      `${name}.case.tsx in its own process: exit ${exit}, ${footer ? "" : "no Bun footer, "}${counts.get("pass") ?? "no"} pass, ${counts.get("fail") ?? "no"} fail\n${plain(stdout + stderr).slice(-6000)}`,
    )
  },
  180_000,
)
