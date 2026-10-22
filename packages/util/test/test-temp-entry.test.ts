import { expect, test } from "bun:test"
import os from "os"
import path from "path"
import { TestTemp } from "../src/test-temp.js"

// Invoked by Core from each package's real cwd/bunfig, with an owned uncontained system-temp fixture.
const expected = process.env.CP062_EXPECT_TEMP
test.skipIf(!expected)("package preload contains temp before the first test", () => {
  expect(os.tmpdir()).toBe(expected!)
  expect(process.env.TEMP).toBe(expected!)
  expect(process.env.TMP).toBe(expected!)
  expect(process.env.TMPDIR).toBe(expected!)
  expect(process.env[TestTemp.TMP_ENV]).toBe(expected!)
})

test.skipIf(process.env.CP062_PRIVATE_TEMP !== "1")("Core runner preload retains its private temp", () => {
  expect(process.env.OPENCODE_TEST_HOME).toBeDefined()
  expect(os.tmpdir()).toBe(path.join(process.env.OPENCODE_TEST_HOME!, "tmp"))
  expect(process.env[TestTemp.TMP_ENV]).toBe(os.tmpdir())
})
