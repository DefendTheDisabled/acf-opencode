// CP-ocp-115 §9.1: CP-ocp-114's N rows on real homes, as pure operands: the schedules and the exact product texts each
// row expects. No process effects; the drivers are in `n-suites.ts`.
import type { NSuite } from "../../../../../cli/script/interlink-homes-suites"
import { InterlinkNetworkText as text } from "../../../../src/acf/interlink/network/text"
import type { Case } from "./report"

/** The lane of enroll, renew and enrolled starts: Windows needs the existing fixture-ancestry wrapper for those. */
const startLane = (windows: boolean) => (windows ? "instrumented" : "ordinary") as Case["lane"]
const qualified = (windows: boolean, win: string, linux: string) => (windows ? `Windows: ${win}` : `ELF Linux: ${linux}`)

export function nRows(windows: boolean) {
  const start = startLane(windows)
  return {
    enrolledA: { id: "Fixture-N-Enrolled-A", lane: start },
    hang: {
      id: "H-LEASE-HANG", lane: "instrumented",
      qualification: qualified(windows, "holder and contender both on the fixture-ancestry child",
        "instrumented holder, ordinary CLI contender"),
    },
    hangRetry: { id: "H-LEASE-HANG retry", lane: start },
  } as const satisfies Record<string, Case>
}

/** Each N suite's own cases, after the shared provision rows. */
export function nSchedule(suite: NSuite, windows: boolean): readonly Case[] {
  const rows = nRows(windows)
  switch (suite) {
    case "h-lease-hang":
      return [rows.enrolledA, rows.hang, rows.hangRetry]
  }
}

// `text.busy`'s fixed parts, split from the product's own rendering around two markers, so no wording is copied here.
const HOME = "\u0001"
const HOLDER = "\u0002"
const rendered = text.busy(HOME, HOLDER)
const [busyHead, busyRest] = rendered.split(JSON.stringify(HOME))
const [busyMiddle, busyTail] = (busyRest ?? "").split(text.escape(HOLDER))
const holderShape = /^(another start|an enrollment helper), PID ([1-9][0-9]*), started (.+), executable (".*")$/

export type BusyLine = {
  readonly home: string
  /** What the lease's diagnostic named; `unreadable` when the start found none it could attribute. */
  readonly holder:
    | { readonly kind: "start" | "helper"; readonly pid: number; readonly birth: string; readonly executable: string }
    | "unreadable"
}

/**
 * The enrolled start's exit-75 line (`network/text.ts` `busy`, written by `cli/src/server-process.ts:121-124`): exactly
 * one stderr line starting with the stable tag, in the product's whole template, with no shortening. Other runtime lines
 * may stand beside it; a second tagged line, a changed template or an unparsable holder is refused.
 */
export function parseBusy(stderr: string): BusyLine {
  if (!busyHead || busyMiddle === undefined || busyTail === undefined) throw new Error("The product busy template changed")
  const tagged = stderr.split(/\r?\n/).filter((line) => line.startsWith(text.leaseDeadline.split(":")[0]! + ":"))
  if (tagged.length !== 1) throw new Error("Expected exactly one INTERLINK_ENROLLED_START_BUSY line")
  const line = tagged[0]!
  if (!line.startsWith(busyHead) || !line.endsWith(busyTail)) throw new Error("The busy line is not the product template")
  const body = line.slice(busyHead.length, line.length - busyTail.length)
  const at = body.indexOf(busyMiddle)
  if (at < 0) throw new Error("The busy line names no holder record")
  const home: unknown = JSON.parse(body.slice(0, at))
  if (typeof home !== "string") throw new Error("The busy line names no home")
  const detail = body.slice(at + busyMiddle.length)
  if (detail === "unreadable") return { home, holder: "unreadable" }
  const match = holderShape.exec(detail)
  const executable: unknown = match && JSON.parse(match[4]!)
  if (!match || typeof executable !== "string") throw new Error("The busy line's holder record is not N's shape")
  return {
    home,
    holder: { kind: match[1] === "another start" ? "start" : "helper", pid: Number(match[2]), birth: match[3]!, executable },
  }
}
