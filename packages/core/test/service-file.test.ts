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

test("Windows removes every case alias before setting or clearing; elsewhere only the exact name is ours", () => {
  const stale = (): Record<string, string> => ({
    opencode_service_file: "stale-a",
    Opencode_Service_File: "stale-b",
    OPENCODE_SERVICE_FILE: "stale-c",
    PATH: "p",
  })
  const cleared = stale()
  ServiceFile.apply(cleared, undefined, "win32")
  expect(cleared).toEqual({ PATH: "p" })
  const set = stale()
  ServiceFile.apply(set, "C:\\state\\opencode\\service-local.json", "win32")
  expect(set).toEqual({ PATH: "p", OPENCODE_SERVICE_FILE: "C:\\state\\opencode\\service-local.json" })
  const posix = stale()
  ServiceFile.apply(posix, undefined, "linux")
  expect(posix).toEqual({ opencode_service_file: "stale-a", Opencode_Service_File: "stale-b", PATH: "p" })
  ServiceFile.apply(posix, "/state/opencode/service-local.json", "linux")
  expect(posix.OPENCODE_SERVICE_FILE).toBe("/state/opencode/service-local.json")
})
