import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ACF: Core's node:sqlite driver checked on Node itself (V2-92 base move, V2-71). The official Node client does not
// load inside `bun test` on every platform, so the fixture is bundled for Node by a `bun build` child process (an
// in-process Bun.build has panicked on Windows) and run with `node`.
const node = Bun.which("node")

const childEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(OPENCODE_|XDG_|ISC_|OTEL_)/.test(name)),
  ) as Record<string, string>

const run = async (command: string[]) => {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe", env: childEnv(), windowsHide: true })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

describe.skipIf(!node)("Core's node:sqlite driver on Node", () => {
  test("keeps row shapes in one transaction and times every statement once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sqlite-node-acf-"))
    try {
      const built = await run([
        process.execPath,
        "build",
        join(import.meta.dir, "fixture", "sqlite-node-acf.ts"),
        "--target=node",
        "--conditions=node",
        `--outdir=${dir}`,
      ])
      expect({ code: built.code, stderr: built.code === 0 ? "" : built.stderr }).toEqual({ code: 0, stderr: "" })
      const output = await Bun.file(join(dir, "sqlite-node-acf.js")).text()
      expect(output).not.toContain("bun:sqlite")

      const ran = await run([node!, join(dir, "sqlite-node-acf.js")])
      expect({ code: ran.code, stderr: ran.code === 0 ? "" : ran.stderr }).toEqual({ code: 0, stderr: "" })
      const result = JSON.parse(ran.stdout.trim().split("\n").at(-1)!)

      // The control: the official client's default prepared cache returns the wrong shapes once the yield lands.
      expect(result.shape.cached).toEqual({
        object: { primary: [[1]], rival: [[2]], ran: true },
        values: { primary: [{ probe: 1 }], rival: [[2]], ran: true },
      })
      // Core's layer keeps each statement's own shape. (The slow-statement timing keeps the forced yield out of the
      // statement, so this alone does not show the cache is off.)
      expect(result.shape.core).toEqual({
        object: { primary: [[1]], rival: [{ probe: 2 }], ran: true },
        values: { primary: [[1]], rival: [[2]], ran: true },
      })
      // The cache is off in Core's layer: three runs of one SQL text prepare it three times; the default, once.
      expect(result.prepares).toEqual({ core: 3, cached: 1 })

      expect(result.slow.results).toEqual({
        rows: [{ one: 1 }, { one: 2 }],
        values: [[3, 4]],
        raw: [{ five: 5 }],
        valuesUnprepared: [[6, 7]],
        failed: "SqlError",
        sync: { rows: [{ eight: 8 }], values: [[9, 10]] },
      })
      const warning = (sql: string, fields: Record<string, unknown> = {}) => [
        "slow sqlite statement",
        { database: ":memory:", durationMs: 1500, ...fields, sql },
      ]
      expect(result.slow.warnings).toEqual([
        warning("SELECT 1 AS one UNION ALL SELECT 2", { rows: 2 }),
        warning("SELECT 3, 4", { rows: 1 }),
        warning("SELECT 5 AS five", { rows: 1 }),
        warning("SELECT 6, 7", { rows: 1 }),
        warning("BEGIN IMMEDIATE", { rows: 0 }),
        warning("INSERT INTO item (id) VALUES (?)", { rows: 0 }),
        warning("COMMIT", { rows: 0 }),
        warning("INSERT INTO item (id) VALUES (?)", { failed: true }),
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 120_000)
})
