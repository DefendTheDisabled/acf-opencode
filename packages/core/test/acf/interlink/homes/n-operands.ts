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
    target: { id: "H-HELPER-TARGET", lane: start,
      qualification: qualified(windows, "A-environment enroll on the fixture-ancestry child, inspect ordinary", "ordinary") },
    outside: { id: "H-HELPER-TARGET outside root", lane: "ordinary" },
    otherChannel: {
      id: "H-HELPER-TARGET other-channel registration", lane: "ordinary",
      qualification: qualified(windows, "refusal ordinary; renew comparison on the fixture-ancestry child", "ordinary"),
    },
    live: {
      id: "H-HELPER-TARGET running target", lane: "ordinary",
      qualification: qualified(windows, "refusals ordinary; B's start on the fixture-ancestry child", "ordinary"),
    },
    database: {
      id: "H-HELPER-TARGET DB path", lane: start,
      qualification: qualified(windows, "helper refusal ordinary; real start on the fixture-ancestry child", "ordinary"),
    },
    renamed: {
      id: "H-ROOTS C-4 rename", lane: start,
      qualification: qualified(windows, "case-only rename (same folder, new stored spelling), fixture-ancestry child",
        "rename (case-sensitive: another name), ordinary CLI"),
    },
    aliased: {
      id: "H-ROOTS C-4 alias", lane: start,
      qualification: qualified(windows, "junction, fixture-ancestry child", "directory symlink, ordinary CLI"),
    },
  } as const satisfies Record<string, Case>
}

/** `network/store.ts:1523-1527`: the attach-time binding comparison of the stored spelling and object. */
export const bindingMismatch = "The actual home, data or state folder does not match its binding"

/**
 * The links-off cause of an enrolled home started after its folder was renamed (`text.failure`, rendered by K verbatim).
 * Windows (case-only): the reference's old spelling still opens the same folder, so the start leases and fails at
 * attach, where the binding's stored spelling differs (`network/bootstrap.ts:160-170`, `store.ts:1523-1527`). Linux: the
 * old name is gone, so the start's first comparison cannot open the reference's home: `home-mismatch` with no detail,
 * since that failure is not a store error (`bootstrap.ts:85-96`).
 */
export const renamedCause = (windows: boolean) =>
  windows ? text.failure("attach", bindingMismatch) : text.failure("home-mismatch")

/** Each N suite's own cases, after the shared provision rows. */
export function nSchedule(suite: NSuite, windows: boolean): readonly Case[] {
  const rows = nRows(windows)
  switch (suite) {
    case "h-lease-hang":
      return [rows.enrolledA, rows.hang, rows.hangRetry]
    case "h-helper-target":
      return [rows.target, rows.outside, rows.otherChannel, rows.live, rows.database]
    case "h-roots-case":
      return [rows.enrolledA, rows.renamed, rows.aliased]
  }
}

// N's operator texts that have no exported constant. Each is pinned to its product source by `n-operands.test.ts`.
/** `server/src/interlink-peer-startup.ts:194-196`, for every channel's registration file in the target's state folder. */
export const registrationRefusal = (file: string) =>
  `The target's service registration ${JSON.stringify(file)} is present or unreadable. Use its existing lifecycle procedure; this helper stops nothing and cannot clear a stale registration.`
/** `cli/script/interlink-peer.ts:122-123`. */
export const outsideRoot = "The resolved data, state, config and database paths must belong to the exact home."
/** `core/src/acf/interlink/network/store.ts:776,784`: a database file with another name. */
export const hardLinkProblem =
  "The service database file has other names (hard links). In 1a the database must be one regular file under one name inside this home"
/** `server/src/interlink-peer-helper.ts:97-102`: the start's own database check, refused before enroll or renew. */
export const shapeRefusal = (problem: string, action: "enroll" | "renew") =>
  `${problem}. An enrolled start would turn this home's links off, so nothing was ${action === "enroll" ? "enrolled" : "renewed"}.`
/** `server/src/interlink-peer-helper.ts:132`. */
export const leaseBusy = "The exact home lease is busy; no mutation was attempted"

/**
 * An ordinary-lane refusal as the real CLI prints it (`cli/script/interlink-peer.ts:134-141`): exit 1, nothing on
 * stdout, and the operator text as the last stderr line, exactly. A success, another exit, or a different text is not it.
 */
export function refusedWith(result: { readonly code: number; readonly stdout: string; readonly stderr: string }, expected: string) {
  const last = result.stderr.split(/\r?\n/).filter((line) => line.trim() !== "").at(-1)
  return result.code === 1 && result.stdout.trim() === "" && last === expected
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
