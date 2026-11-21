// ACF: CP-int-015. Agent shells receive the managed service's own registration file as a path, or nothing.
import { expect, test } from "bun:test"
import path from "path"
import { ServiceFile } from "@opencode/core/service-file"

test("only an absolute registration path is exported", () => {
  const absolute = path.resolve("state", "opencode", "service-local.json")
  expect(ServiceFile.make(absolute)).toEqual({ file: absolute })
  expect(ServiceFile.make(path.join("state", "opencode", "service-local.json"))).toEqual({ file: undefined })
  expect(ServiceFile.make("")).toEqual({ file: undefined })
  expect(ServiceFile.make(undefined)).toEqual({ file: undefined })
  expect(ServiceFile.ENV).toBe("OPENCODE_SERVICE_FILE")
})
