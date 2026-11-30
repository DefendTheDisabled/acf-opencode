// ACF: CP-ocp-113 (C27, 2.21; the co-owner's check 11). K-T-SEAMS on the constructed production graph: the lifecycle
// object the command line's managed start actually builds, through `serve --service`'s own handler, carries no `test`
// part, so no K or N test port can reach the server (`server/src/process.ts` reads only `lifecycle.test`). The
// confusable: the same start called with a test composition carries it, and this test sees it. Each start runs in a
// child process with its own fixture home; the child's runtime plugin records the lifecycle at the server's `start` and
// ends the launch before any server runs (`fixture/production-lifecycle.ts`). Synthetic values only.
import { expect, test } from "bun:test"
import { Schema } from "effect"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { transpilerCache } from "./fixture/environment"

const driver = path.join(import.meta.dir, "fixture/production-lifecycle.ts")

/** The recorder's line: whether the start built a lifecycle, its listener, its keys and its `test` part. */
const Report = Schema.fromJsonString(
  Schema.Struct({
    lifecycle: Schema.Boolean,
    listener: Schema.Boolean,
    keys: Schema.Array(Schema.String),
    test: Schema.NullOr(Schema.Literals(["composition", "other"])),
  }),
)

/** One managed start in a fresh fixture home: the lifecycle it built, as the recorder printed it. */
async function lifecycleOf(mode: "serve" | "carrier") {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), "Fixture-production-lifecycle-"))
  try {
    const home = path.join(base, "home")
    const config = path.join(home, "config", "opencode")
    for (const folder of [config, path.join(home, "data", "opencode"), path.join(home, "state", "opencode")])
      await mkdir(folder, { recursive: true })
    await writeFile(path.join(config, "service-local.json"), JSON.stringify({ port: 47_111 }))
    const child = Bun.spawn([process.execPath, "--no-env-file", driver, mode], {
      env: {
        ...process.env,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
        FIXTURE_HOME: home,
        HOME: home,
        USERPROFILE: home,
        OPENCODE_CONFIG: undefined,
        OPENCODE_CONFIG_DIR: undefined,
        OPENCODE_DB: path.join(home, "opencode.db"),
        OPENCODE_TEST_HOME: home,
        XDG_CACHE_HOME: path.join(home, "cache"),
        XDG_CONFIG_HOME: path.join(home, "config"),
        XDG_DATA_HOME: path.join(home, "data"),
        XDG_STATE_HOME: path.join(home, "state"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const lines = stdout.split("\n").filter((line) => line.startsWith("FIXTURE-LIFECYCLE "))
    if (code !== 0 || lines.length !== 1)
      throw new Error(`the driver recorded ${lines.length} starts (exit ${code}):\n${stdout}\n${stderr}`)
    return Schema.decodeUnknownSync(Report)(lines[0]!.slice("FIXTURE-LIFECYCLE ".length))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

test("K-T-SEAMS (production graph): `serve --service`'s own start builds a lifecycle with no test part", async () => {
  const report = await lifecycleOf("serve")
  // The managed start's lifecycle, the one with a listener; an absent part is absent, not `undefined`.
  expect(report.lifecycle).toBe(true)
  expect(report.listener).toBe(true)
  expect(report.keys).not.toContain("test")
  expect(report.test).toBeNull()
}, 60_000)

test("K-T-SEAMS (production graph), confusable: the same start with a test composition carries it", async () => {
  const report = await lifecycleOf("carrier")
  expect(report.listener).toBe(true)
  expect(report.keys).toContain("test")
  expect(report.test).toBe("composition")
}, 60_000)
