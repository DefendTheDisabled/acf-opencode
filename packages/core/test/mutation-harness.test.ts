// Calibrates the mutation harness (script/mutation/run.ts, CP-ocp-056 TEST-01) through the exact path its campaign
// uses: the running executable, Core's isolated script/test.ts dispatcher, then a real `bun test` child. A kill must
// be an assertion failure; load and syntax failures, unmatched paths and skip-only selections are errors, never
// kills or green baselines. Fixtures are written outside the package so the suite and typecheck never see them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { command, run } from "../script/mutation/run"

const repository = path.resolve(import.meta.dir, "../../..")
const cases = {
  pass: [
    'import { expect, test } from "bun:test"',
    'test("passes", () => {',
    "  console.log(`calibration-runtime=${process.execPath}`)",
    "  expect(1).toBe(1)",
    "})",
  ],
  fail: ['import { expect, test } from "bun:test"', 'test("fails", () => expect(1).toBe(2))'],
  skip: ['import { expect, test } from "bun:test"', 'test.skip("skipped", () => expect(1).toBe(1))'],
  slow: ['import { test } from "bun:test"', 'test("slow", () => Bun.sleep(2000))'],
  load: ['import { test } from "bun:test"', 'throw new Error("calibration load failure")', 'test("never", () => {})'],
  syntax: ['import { test } from "bun:test"', 'test("never", () => { const = 1 })'],
}
const state = { directory: "" }
const file = (name: keyof typeof cases | "missing") => path.join(state.directory, `${name}.case.ts`)
const calibrate = (...names: Array<keyof typeof cases | "missing">) =>
  run({ repository, runner: process.execPath, suite: { package: "core", files: names.map(file) } })

beforeAll(async () => {
  state.directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mutation-calibration-")))
  await Promise.all(
    Object.entries(cases).map(([name, lines]) => fs.writeFile(file(name as keyof typeof cases), lines.join("\n") + "\n")),
  )
})
afterAll(() => fs.rm(state.directory, { recursive: true, force: true }))

describe("mutation harness calibration", () => {
  test("dispatches Core suites through the running executable and script/test.ts", () => {
    const invocation = command({
      repository,
      runner: process.execPath,
      suite: { package: "core", files: ["test/git-restore.test.ts"], pattern: "gitlink" },
      timeout: "45000",
    })
    expect(invocation.cwd).toBe(path.join(repository, "packages", "core"))
    expect(invocation.cmd).toEqual([
      process.execPath,
      "--no-env-file",
      "--no-install",
      "run",
      "script/test.ts",
      "--no-env-file",
      "--no-install",
      "--timeout",
      "45000",
      "./test/git-restore.test.ts",
      "--test-name-pattern",
      "gitlink",
    ])
  })

  test("dispatches other packages straight to their own test runner with the same restrictions", () => {
    const invocation = command({
      repository,
      runner: process.execPath,
      suite: { package: "server", files: ["test/session-revert-refusal.test.ts"] },
    })
    expect(invocation.cwd).toBe(path.join(repository, "packages", "server"))
    expect(invocation.cmd).toEqual([
      process.execPath,
      "test",
      "--no-env-file",
      "--no-install",
      "--timeout",
      "30000",
      "./test/session-revert-refusal.test.ts",
    ])
  })

  test(
    "a requested timeout reaches the test process",
    async () => {
      const result = await run({
        repository,
        runner: process.execPath,
        suite: { package: "core", files: [file("slow")] },
        timeout: "200",
      })
      expect({ outcome: result.outcome, fail: result.fail }).toEqual({ outcome: "killed", fail: 1 })
    },
    60_000,
  )

  test(
    "a passing selection is green, and its test ran on the harness's own executable",
    async () => {
      const result = await calibrate("pass")
      expect({ outcome: result.outcome, pass: result.pass, fail: result.fail }).toEqual({
        outcome: "survived",
        pass: 1,
        fail: 0,
      })
      expect(result.output).toContain(`calibration-runtime=${process.execPath}`)
    },
    60_000,
  )

  test(
    "an assertion failure is a kill",
    async () => {
      const result = await calibrate("fail")
      expect({ outcome: result.outcome, fail: result.fail, errors: result.errors }).toEqual({
        outcome: "killed",
        fail: 1,
        errors: 0,
      })
    },
    60_000,
  )

  for (const [name, selection] of [
    ["a skip-only selection", ["skip"]],
    ["a module that throws while loading", ["load"]],
    ["a syntax error", ["syntax"]],
    ["a passing file beside one that fails to load", ["pass", "load"]],
    ["a test path that does not exist", ["missing"]],
  ] as const)
    test(
      `${name} is an error, never a kill or a green baseline`,
      async () => {
        const result = await calibrate(...selection)
        expect(result.outcome, `${result.why}\n${result.output}`).toBe("errored")
      },
      60_000,
    )
})
