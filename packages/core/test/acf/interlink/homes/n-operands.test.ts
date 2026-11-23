// CP-ocp-115 §9.1: the N suites' pure operands, against the product's own texts.
import { expect, test } from "bun:test"
import { isNSuite, isSuite, nSuites } from "../../../../../cli/script/interlink-homes-suites"
import { InterlinkNetworkText as text } from "../../../../src/acf/interlink/network/text"
import { nSchedule, parseBusy } from "./n-operands"

const home = String.raw`C:\Fixture runs\cp115\FixtureA`
const executable = String.raw`C:\runtime\bun.exe`

test("each N suite is a commissioned standalone suite with distinct cases on both platforms", () => {
  const wrapper = /^(?:smoke|corpus(?:-unrecorded)?|h-[a-z0-9]+(?:-[a-z0-9]+)*)$/
  for (const suite of nSuites) {
    expect(isSuite(suite) && isNSuite(suite) && wrapper.test(suite)).toBe(true)
    for (const windows of [true, false]) {
      const ids = nSchedule(suite, windows).map((row) => row.id)
      expect(new Set(ids).size).toBe(ids.length)
    }
  }
  expect(isNSuite("h-smoke") || isNSuite("n-registry-control")).toBe(false)
})

test("the busy line: the product's own rendering parses for a start or a helper, or an unreadable record", () => {
  const start = parseBusy(`noise\n${text.busy(home, `another start, PID 4242, started 2026-11-23T01:02:03.004Z, executable ${JSON.stringify(executable)}`)}\r\n`)
  expect(start).toEqual({ home, holder: { kind: "start", pid: 4242, birth: "2026-11-23T01:02:03.004Z", executable } })
  const helper = parseBusy(text.busy(home, `an enrollment helper, PID 7, started fixture-birth, executable ${JSON.stringify(executable)}`))
  expect(helper.holder).toEqual({ kind: "helper", pid: 7, birth: "fixture-birth", executable })
  expect(parseBusy(text.busy(home, "unreadable"))).toEqual({ home, holder: "unreadable" })
})

test("the busy line: a missing or repeated tag, the ordinary unverified failure, or a changed template is refused", () => {
  const valid = text.busy(home, `another start, PID 1, started b, executable ${JSON.stringify(executable)}`)
  expect(() => parseBusy("The enrolled start failed")).toThrow("exactly one")
  expect(() => parseBusy(`${valid}\n${valid}`)).toThrow("exactly one")
  // CP-ocp-114 row 141's ordinary failure carries no tag: never read as the 75 line.
  expect(() => parseBusy(text.unverified(home, "a lease fault"))).toThrow("exactly one")
  expect(() => parseBusy(valid.replace("Registration controls", "Registry controls"))).toThrow("template")
  expect(() => parseBusy(valid.replace("another start, PID", "a stranger, PID"))).toThrow("holder record")
  expect(() => parseBusy(valid.replace("PID 1", "PID 01"))).toThrow("holder record")
})
