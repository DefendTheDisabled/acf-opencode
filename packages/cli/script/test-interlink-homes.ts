// CP-ocp-115: explicit qualification command, not an OpenCode command or CI hook.
import path from "node:path"

if (import.meta.main) {
  const args = process.argv.slice(2)
  const suites = ["pilot", "pair", "smoke", "n-registry-control", "n-address-control", "h-smoke", "h-nh1-held", "h-nh1-failed", "h-nh1-recovered",
    "h-retry", "h-retry-control", "h-passive", "h-passive-control"]
  if (args.length !== 2 || !suites.includes(args[0]) || !path.isAbsolute(args[1])) {
    console.error(
      `Usage: bun --no-env-file --no-install test-interlink-homes.ts <${suites.join("|")}> <absolute private input JSON>`,
    )
    process.exitCode = 2
  } else {
    // Separate test process; this CLI package has no dependency on Core's implementation.
    const controller = path.resolve(import.meta.dir, "../../core/test/acf/interlink/homes/cases.ts")
    const runtime = Bun.spawn([process.execPath, "--no-env-file", "--no-install", controller, ...args], {
      cwd: import.meta.dir,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exitCode = await runtime.exited
  }
}
