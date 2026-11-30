// CP-ocp-115 §9.1: CP-ocp-114's N rows on real homes, as pure operands: the schedules and the exact product texts each
// row expects. No process effects; the drivers are in `n-suites.ts`.
import type { NSuite } from "../../../../../cli/script/interlink-homes-suites"
import { InterlinkNetworkText as text } from "../../../../src/acf/interlink/network/text"
import type { Case } from "./report"

/** Markers split from the product's own renderings (`text.busy`, `text.disabled`), so no wording is copied here. */
const HOME = "\u0001"
const HOLDER = "\u0002"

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
        "instrumented holder, ordinary CLI contender: no contender cut stream, so its untaken lease is source-backed"),
    },
    hangRetry: { id: "H-LEASE-HANG retry", lane: start },
    target: { id: "H-HELPER-TARGET", lane: start,
      qualification: qualified(windows, "A-environment enroll on the fixture-ancestry child, inspect ordinary", "ordinary") },
    outside: { id: "H-HELPER-TARGET outside root", lane: "ordinary" },
    otherChannel: {
      id: "H-HELPER-TARGET other-channel registration", lane: "ordinary",
      qualification: qualified(windows, "refusal ordinary; renew comparison on the fixture-ancestry child", "ordinary"),
    },
    nativeRoots: {
      id: "H-HELPER-TARGET native-folder roots", lane: "ordinary",
      qualification: qualified(windows,
        "every case ordinary (refusals before the helper loads; valid cases are read-only inspect); junctions; another " +
          "case of opencode included",
        "every case ordinary; directory symlinks; no case variant (case-sensitive: another case is another name)"),
    },
    live: {
      id: "H-HELPER-TARGET running target", lane: "ordinary",
      qualification: qualified(windows, "refusals ordinary; B's start on the fixture-ancestry child", "ordinary"),
    },
    database: {
      id: "H-HELPER-TARGET DB path", lane: start,
      // The fixture environment and the saved config name the same database, so this is not a saved-env precedence test.
      qualification: qualified(windows,
        "shape parity (one database-shape check in helper and start), not saved-env precedence; helper refusal " +
          "ordinary; real start on the fixture-ancestry child",
        "shape parity (one database-shape check in helper and start), not saved-env precedence; ordinary: no cut " +
          "stream, so the start's untaken lease is source-backed"),
    },
    renamed: {
      id: "H-ROOTS C-4 rename", lane: start,
      qualification: qualified(windows,
        "case-only rename (same folder, new on-disk spelling), fixture-ancestry child; home-mismatch before the lease",
        "rename (case-sensitive: another name), ordinary CLI; home-mismatch before the lease (no cut stream: source-backed)"),
    },
    aliased: {
      id: "H-ROOTS C-4 alias", lane: start,
      qualification: qualified(windows, "junction, fixture-ancestry child", "directory symlink, ordinary CLI"),
    },
    race: { id: "H-OFFLINE-ACTS first-enrolment race", lane: start },
    liveActs: {
      id: "H-OFFLINE-ACTS live target", lane: "ordinary",
      qualification: qualified(windows, "refusals ordinary; A's start on the fixture-ancestry child", "ordinary"),
    },
    held: {
      id: "H-OFFLINE-ACTS start holds lease", lane: "instrumented",
      qualification: qualified(windows, "held start on the fixture-ancestry child; retire ordinary",
        "instrumented held start; retire ordinary"),
    },
    replay: {
      id: "H-OFFLINE-ACTS exact-G replay", lane: start,
      qualification: qualified(windows, "G2 enrolled on the fixture-ancestry child; replay ordinary", "ordinary"),
    },
    inspect: { id: "H-OFFLINE-ACTS inspect read-only", lane: "ordinary" },
    repair: {
      id: "H-OFFLINE-ACTS repair-permissions", lane: "ordinary",
      qualification: qualified(windows, "refusal on the scratch vault's ancestor chain only",
        "owner-private vault, nothing to tighten"),
    },
    escapeStopped: { id: "H-CRASH-RECOVERY escape refusals, stopped target", lane: "ordinary" },
    escapeRunning: {
      id: "H-CRASH-RECOVERY escape refusals, running target", lane: "ordinary",
      qualification: qualified(windows, "refusals ordinary; A's start on the fixture-ancestry child", "ordinary"),
    },
    disabled: {
      id: "H-CRASH-RECOVERY fault and disable (surrogate)", lane: "instrumented",
      qualification: qualified(windows,
        "SURROGATE: abrupt kill at n.lease.acquired before registration on the fixture-ancestry child (no ABI fault, " +
          "parked work or sibling observation); escape ordinary; native own view, absent-marker control on B",
        "SURROGATE: abrupt kill at n.lease.acquired before registration on the owned child (no ABI fault, parked work " +
          "or sibling observation); escape ordinary; native own view, absent-marker control on B"),
    },
    enabled: {
      id: "H-CRASH-RECOVERY enable", lane: start,
      qualification: qualified(windows, "escape ordinary; restart on the fixture-ancestry child", "ordinary"),
    },
    deadRegistration: {
      id: "H-CRASH-RECOVERY present-but-dead registration", lane: "ordinary",
      qualification: qualified(windows,
        "A's start on the fixture-ancestry child, killed by TerminateProcess after it registered and linked; escape and " +
          "retire ordinary; renew and enroll on the fixture-ancestry child",
        "A's ordinary start, killed by SIGKILL after it registered and linked, and reaped before any check; every act " +
          "ordinary"),
    },
  } as const satisfies Record<string, Case>
}

/** `network/bootstrap.ts:98-99` (9c6a47fff8): the start's own comparison of the reference with these folders. */
export const copyMismatch = "The enrollment reference does not name these folders and this vault"

/**
 * The links-off cause of an enrolled home started after its folder was renamed, case-only included, on every OS
 * (`text.failure`, rendered by K verbatim): before any lease, `Vault.matches` is false (`network/store.ts:984-997`, `realSpelling` `:900`: the
 * home's real spelling is not the one the helper recorded, or the recorded folder is gone), so `prepare` reports
 * `home-mismatch` with that detail (`bootstrap.ts:96-106`) under the "copied, moved or renamed" remedy (`text.ts:11-12`).
 */
export const renamedCause = text.failure("home-mismatch", copyMismatch)

/** `network/store.ts:862` (9c6a47fff8): the database check's detail when the database is not inside the named home. */
export const databaseAway = "The service database is not inside this home's folder"
/**
 * The links-off cause of a copy beside its original, started on the original's reference (9c6a47fff8, N1). The start's
 * home is now the reference's own (`server/src/interlink-peer.ts:55`), which still exists, so `Vault.matches` passes and
 * the copy's own database, outside that home, is the first fact refused (`bootstrap.ts:101-102`, `store.ts:862-871`).
 * Before N1 the start's home was the copy's own and the same copy failed at the comparison: `renamedCause`'s detail.
 */
export const copyBesideCause = text.failure("home-mismatch", databaseAway)
/** `network/bootstrap.ts:130-133` (9c6a47fff8): N1's binding check before the lease found other folders bound. */
export const bindingMismatch = "The actual home, data or state folder does not match its binding"
/**
 * The links-off cause of a start whose data or state folder is not the one its grant binds, though its home and
 * database pass (9c6a47fff8, N1): a copy nested inside its original, or a home whose data or state folder was renamed
 * with the start pointed at the new name. `bindsBeforeLease` is false (`store.ts:1003-1015`), before any lease.
 */
export const bindingCause = text.failure("home-mismatch", bindingMismatch)

/** Each N suite's own cases, after the shared provision rows. */
export function nSchedule(suite: NSuite, windows: boolean): readonly Case[] {
  const rows = nRows(windows)
  switch (suite) {
    case "h-lease-hang":
      return [rows.enrolledA, rows.hang, rows.hangRetry]
    case "h-helper-target":
      return [rows.target, rows.outside, rows.otherChannel, rows.nativeRoots, rows.live, rows.database]
    case "h-roots-case":
      return [rows.enrolledA, rows.renamed, rows.aliased]
    case "h-offline-acts":
      return [rows.race, rows.liveActs, rows.held, rows.replay, rows.inspect, rows.repair]
    case "h-crash-recovery":
      // The commissioned refusals come first, each its own row: a later failure of the surrogate positive leaves them.
      return [rows.enrolledA, rows.escapeStopped, rows.escapeRunning, rows.disabled, rows.enabled, rows.deadRegistration]
  }
}

// N's operator texts that have no exported constant. Each is pinned to its product source by `n-operands.test.ts`.
/**
 * `server/src/interlink-peer-startup.ts:238-239` (e33b0d97a9, CP-ocp-114 §14.22): any channel's registration in the
 * target's state folder that Core's `registrationLiveness` does not judge `dead` (a live or reused PID, or a file it
 * cannot judge), for the startup escape and every stopped-home helper alike. A `dead` registration passes as absent.
 */
export const registrationRefusal = (file: string) =>
  `The target's service registration ${JSON.stringify(file)} is present, and the process it records is not proved gone, so this home is not proved stopped. If its service is running, stop it through its own lifecycle procedure, then retry; this helper stops nothing and removes no registration. A registration it cannot judge (not a regular file, unreadable, not in a registration's shape, naming a process this account may not query, or replaced while it was judged) refuses the same way: check that file and its service by hand.`
/** `cli/script/interlink-peer.ts:122-123`. */
export const outsideRoot = "The resolved data, state, config and database paths must belong to the exact home."
/**
 * `cli/script/interlink-peer.ts:139-147` (b4deb4ca31): enroll, inspect, renew and repair-permissions refuse a data or
 * state root that is not native's `opencode` folder by its declared spelling or its real path, quoting the declared,
 * normalised operand. Retirement, the startup escape and the config root are not subject to it.
 */
/**
 * `server/src/interlink-peer-helper.ts:159-161` (b4deb4ca31): an enroll receipt names the folders its grant binds and
 * the lookup file the start reads, as the helper resolved them. The fields that differ from `expected`; none when it
 * names exactly them. A receipt without them (an earlier product) differs in all three.
 */
export function receiptProblems(result: unknown, expected: { readonly dataRoot: string; readonly stateRoot: string; readonly lookup: string }) {
  const value = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {}
  const bound = typeof value.bound === "object" && value.bound !== null ? (value.bound as Record<string, unknown>) : {}
  return [
    ...(bound.dataRoot === expected.dataRoot ? [] : ["bound.dataRoot"]),
    ...(bound.stateRoot === expected.stateRoot ? [] : ["bound.stateRoot"]),
    ...(value.lookup === expected.lookup ? [] : ["lookup"]),
  ]
}

export const nativeFolderRefusal = (flag: "--data-root" | "--state-root", declared: string) =>
  `${flag} must be the "opencode" folder inside its base folder, as OpenCode itself resolves it; ${JSON.stringify(declared)} is not.`
/** `core/src/acf/interlink/network/store.ts:776,784`: a database file with another name. */
export const hardLinkProblem =
  "The service database file has other names (hard links). In 1a the database must be one regular file under one name inside this home"
/** `server/src/interlink-peer-helper.ts:97-102`: the start's own database check, refused before enroll or renew. */
export const shapeRefusal = (problem: string, action: "enroll" | "renew") =>
  `${problem}. An enrolled start would turn this home's links off, so nothing was ${action === "enroll" ? "enrolled" : "renewed"}.`
/** `server/src/interlink-peer-helper.ts:178`. */
export const leaseBusy = "The exact home lease is busy; no mutation was attempted"

/** Whether the vault's `registry.json` existed when a controller read it just before an enroll. */
export type RegistryPresence = "absent" | "present"
/**
 * CP-ocp-114 N5 (9c6a47fff8): an enroll receipt says whether it created the account's identity, the vault's enroll
 * signer. The helper reads the registry under the lease, and only a missing `registry.json` is no previous registry
 * (`network/store.ts:1188-1216`), so a fresh vault's first enrolment is "created" and every later one, a reuse of a
 * grant included, "reused" (`network/local.ts:78,97,210`). Undefined when the receipt says exactly what the
 * registry's presence before it makes it; otherwise the problem. A receipt without the field (pre-N5) is a problem.
 */
export function accountIdentityProblem(result: unknown, registry: RegistryPresence) {
  const value = typeof result === "object" && result !== null ? (result as Record<string, unknown>) : {}
  const expected = registry === "absent" ? "created" : "reused"
  return value.accountIdentity === expected
    ? undefined
    : `The enroll receipt's accountIdentity is ${JSON.stringify(value.accountIdentity) ?? "missing"}, but the vault's ` +
      `registry was ${registry} just before it, so it must be ${JSON.stringify(expected)}`
}

/** `network/local.ts:292`: a retirement receipt claims only the signed registry record. */
export const retiredObservation = "Signed retirement in the local registry only; no K completion or process state is proved."
/** `network/local.ts:343`: inspect of a reference that names its current, verified grant. */
export const matchedObservation = "The reference matches its verified home grant."
/** `network/local.ts:379-387`: repair-permissions found nothing to tighten. */
export const alreadyPrivate =
  "The shared registry and the home key were already private; nothing was changed. The host's shared enrollment signer key is outside this repair and was not inspected; its custody is the vault owner's to verify by hand."
/** `store.win32.ts:228`, the ancestor problem the provision row's Windows enroll refusal already meets. */
export const unsafeAncestor = "other accounts can write to the ancestor"

type Exit = { readonly code: number; readonly stdout: string; readonly stderr: string }
const lastLine = (stderr: string) => stderr.split(/\r?\n/).filter((line) => line.trim() !== "").at(-1)
const enrolled = (value: unknown) =>
  typeof value === "object" && value !== null && (value as { type?: unknown }).type === "enrolled"
    ? (value as { readonly reused?: unknown; readonly reference?: unknown })
    : undefined

/**
 * The Windows fixture child's structured report of the error its helper call threw, sent before the child fails:
 * `operator` when it is N's `OperatorError`, whose message the CLI prints as its one line (`cli/script/interlink-peer.ts:
 * 130-141`). The instrumented lane has no CLI catch, so its stderr is a test runner's failure report, not that line.
 */
export type HelperRefusal = { readonly operator: boolean; readonly message: string }

/**
 * Two first enrolments of one home over its one home lease: exactly one fresh grant; the other either refused at the
 * held lease (`interlink-peer-helper.ts:132`: an `OperatorError` with exactly that message) or, serialised after it,
 * reused that very grant (`network/local.ts:78-94`). Ordinary: the CLI's exact one-line refusal. Instrumented: the
 * child's structured refusal, exactly; text merely quoting the lease message elsewhere in stderr is not that refusal.
 */
export function raceOutcome(
    sides: readonly [Exit & { readonly result?: unknown; readonly refusal?: HelperRefusal },
      Exit & { readonly result?: unknown; readonly refusal?: HelperRefusal }],
    instrumented: boolean) {
  const winners = sides.flatMap((side, index) => (side.code === 0 && enrolled(side.result)?.reused === false ? [index] : []))
  if (winners.length !== 1) throw new Error("Expected exactly one fresh grant from the two first enrolments")
  const winner = winners[0]!
  const loser = sides[1 - winner]!
  if (loser.code === 0) {
    const other = enrolled(loser.result)
    if (other?.reused === true && JSON.stringify(other.reference) === JSON.stringify(enrolled(sides[winner]!.result)!.reference))
      return { winner, loser: "reused" as const }
    throw new Error("The other enrolment neither refused nor reused the one fresh grant")
  }
  const busy = instrumented
    ? loser.code === 1 && loser.refusal?.operator === true && loser.refusal.message === leaseBusy
    : refusedWith(loser, leaseBusy)
  if (busy) return { winner, loser: "busy" as const }
  throw new Error("The other enrolment failed for another reason than the held home lease")
}

/**
 * The home grants a stopped registry holds (`network/store.ts:103-131,273-295`): each local profile's `homeGrants`
 * names its `home-grant` records, whose data carry the grant and service IDs. Grant IDs are never reissued (`:291-292`).
 */
export function registryGrants(text: string) {
  const registry = JSON.parse(text) as { profiles?: unknown }
  if (!registry.profiles || typeof registry.profiles !== "object") throw new Error("The registry has no profiles")
  return Object.entries(registry.profiles as Record<string, unknown>).flatMap(([profile, value]) => {
    const { homeGrants, records } = value as { homeGrants?: unknown; records?: Record<string, unknown> }
    if (!Array.isArray(homeGrants) || !records || typeof records !== "object") throw new Error("A profile lacks its grant index")
    return homeGrants.map((record) => {
      const body = (records[String(record)] as { body?: { type?: unknown; data?: Record<string, unknown> } } | undefined)?.body
      if (body?.type !== "home-grant" || typeof body.data?.grantID !== "string" || typeof body.data.serviceID !== "string")
        throw new Error("A grant index names no home-grant record")
      return { profile, record: String(record), grantID: body.data.grantID, serviceID: body.data.serviceID }
    })
  })
}

/** The grants `after` holds that `before` did not, by grant ID. */
export function freshGrants(before: string, after: string) {
  const old = new Set(registryGrants(before).map((grant) => grant.grantID))
  return registryGrants(after).filter((grant) => !old.has(grant.grantID))
}

/**
 * A Windows path split at its volume, which must be the vault's own: N shows the real chain in the volume-GUID form
 * (`network/store.ts:634-636`, `store.win32.ts:237-253,482-502`), so a GUID prefix must be the GUID the controller
 * established for the vault's drive, and a drive prefix that very drive. Below the volume it is folded to lower case
 * (the scratch chain is case-insensitive); an unrecognised or other volume gives `undefined`.
 */
function onVolume(value: string, volume: { readonly drive: string; readonly guid: string }) {
  const guid = /^\\\\\?\\Volume\{([0-9a-fA-F-]+)\}(.*)$/.exec(value)
  const drive = /^(?:\\\\\?\\)?([A-Za-z]):(.*)$/.exec(value)
  const own = /^\\\\\?\\Volume\{([0-9a-fA-F-]+)\}\\?$/.exec(volume.guid)
  if (!own || !/^[A-Za-z]:$/.test(volume.drive)) throw new Error("The vault's volume was not established")
  const rest = guid
    ? guid[1]!.toLowerCase() === own[1]!.toLowerCase() ? guid[2]! : undefined
    : drive && `${drive[1]!}:`.toLowerCase() === volume.drive.toLowerCase() ? drive[2]! : undefined
  return rest === undefined ? undefined : rest.replace(/\\+$/, "").toLowerCase()
}

/**
 * repair-permissions' refusal on Windows' scratch chain (`network/store.ts:199-215`, `open` keeps the repair form): the
 * manual-owner text naming a proper ancestor of this run's vault on the vault's own volume, with the provision row's
 * own ancestor problem.
 */
export function repairRefused(result: Exit, vault: string, volume: { readonly drive: string; readonly guid: string }) {
  const match = /^Cannot repair (".*"): (.+)\. The vault owner must correct custody by hand before retrying\.$/.exec(lastLine(result.stderr) ?? "")
  if (result.code !== 1 || result.stdout.trim() !== "" || !match) return undefined
  const shown: unknown = JSON.parse(match[1]!)
  if (typeof shown !== "string" || match[2] !== unsafeAncestor) return undefined
  const parent = onVolume(shown, volume)
  const child = onVolume(vault, volume)
  if (parent === undefined || child === undefined || !child.startsWith("\\")) return undefined
  return (parent === "" || child.startsWith(`${parent}\\`)) ? shown : undefined
}

/** `server/src/interlink-peer-startup.ts:325`. */
export const foreignState = "The state folder does not belong to the commissioned home"
/**
 * `interlink-peer-startup.ts:204-211`, reached from `recover` (`:330`) before any marker or reference comparison when
 * the addressed state folder's lookup is absent or undecodable, as in a raw state base. Not `noMatch`, which needs a
 * decodable lookup that does not match (`:341-342`).
 */
export const unverifiedMetadata = "The exact public startup metadata could not be verified"
/** `interlink-peer-startup.ts:341-342`: neither a marker nor a reference matching this home and vault for the action. */
export const noMatch = "No matching disabled marker or enrollment reference for this action"
/** `interlink-peer-startup.ts:334-335`: a marker for this home under another channel. */
export const wrongDisabled = "Wrong disabled target"
/** `interlink-peer-startup.ts:378-381`. */
export const restored = "The original public bytes were restored; no startup fault or identity was repaired."

const quarantine = /^interlink-peer\.quarantine-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/

/**
 * The disable-startup marker the escape returned and placed (`interlink-peer-startup.ts:358-366`): this exact home and
 * channel, a time within the call, and the quarantined original by name and SHA-256. Returns the reasons it is not.
 */
export function markerProblems(value: unknown, expected: {
  readonly home: string; readonly channel: string; readonly from: number; readonly to: number; readonly sha256: string
}) {
  const marker = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>
  const reference = (typeof marker.reference === "object" && marker.reference !== null ? marker.reference : {}) as Record<string, unknown>
  return [
    marker.format === 1 && marker.kind === "disabled-startup" ? undefined : "not a disable-startup marker",
    marker.homeRoot === expected.home ? undefined : "another home",
    marker.channel === expected.channel ? undefined : "another channel",
    typeof marker.disabledAt === "number" && marker.disabledAt >= expected.from && marker.disabledAt <= expected.to
      ? undefined : "a time outside the call",
    typeof reference.basename === "string" && quarantine.test(reference.basename) ? undefined : "no quarantine name",
    reference.sha256 === expected.sha256 ? undefined : "another original",
    Object.keys(marker).length === 6 && Object.keys(reference).length === 2 ? undefined : "extra fields",
  ].filter((reason): reason is string => reason !== undefined)
}

// `text.disabled`'s fixed parts around its local time and target, split from the product's own rendering.
const disabledProbe = text.disabled(0, HOME)
const [disabledHead, disabledTail] = disabledProbe.split(text.escape(HOME))
const [disabledLead, disabledTarget] = (disabledHead ?? "").split(text.localTime(0))
const renderedTime = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) ([+-])(\d{2}):(\d{2})$/

/**
 * The disabled boot's own diagnostic (`network/text.ts` `disabled`, K's links line): the marker's target and the minute
 * of its time. The service renders local time in its own zone (the fixture child's test runner may use UTC), so the
 * rendered offset is read, not assumed.
 */
export function readDisabled(diagnostic: string) {
  if (!disabledLead || disabledTarget === undefined || disabledTail === undefined) throw new Error("The product template changed")
  if (!diagnostic.startsWith(disabledLead) || !diagnostic.endsWith(disabledTail)) throw new Error("Not N's disabled diagnostic")
  const body = diagnostic.slice(disabledLead.length, diagnostic.length - disabledTail.length)
  const at = body.indexOf(disabledTarget)
  const time = renderedTime.exec(at < 0 ? "" : body.slice(0, at))
  if (!time) throw new Error("The disabled diagnostic's time is not a rendered local time")
  const [, y, mo, d, h, mi, sign, oh, om] = time
  const offset = (sign === "-" ? -1 : 1) * (Number(oh) * 60 + Number(om)) * 60_000
  return {
    minute: Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)) - offset,
    target: body.slice(at + disabledTarget.length),
  }
}

/**
 * An ordinary-lane refusal as the real CLI prints it (`cli/script/interlink-peer.ts:134-141`): exit 1, nothing on
 * stdout, and the operator text as the last stderr line, exactly. A success, another exit, or a different text is not it.
 */
export function refusedWith(result: { readonly code: number; readonly stdout: string; readonly stderr: string }, expected: string) {
  const last = result.stderr.split(/\r?\n/).filter((line) => line.trim() !== "").at(-1)
  return result.code === 1 && result.stdout.trim() === "" && last === expected
}

// `text.busy`'s fixed parts, split from the product's own rendering around two markers, so no wording is copied here.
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
 * The busy line's holder against the lease's own diagnostic record read just before (`network/store.ts:924-941,984-990`:
 * kind `service` or `helper`, pid, birth, executable): the fields that differ, none when the line repeats that record
 * (`server/src/interlink-peer.ts:63-67` renders `service` as "another start"). The record's `home` is its canonical
 * spelling and is not a busy-line field. This compares two product statements, not the holder's OS birth witness.
 */
export function holderMismatches(holder: BusyLine["holder"], record: Readonly<Record<string, unknown>>) {
  if (holder === "unreadable") return ["unreadable"]
  return [
    ...(record.kind === (holder.kind === "start" ? "service" : "helper") ? [] : ["kind"]),
    ...(record.pid === holder.pid ? [] : ["pid"]),
    ...(record.birth === holder.birth ? [] : ["birth"]),
    ...(record.executable === holder.executable ? [] : ["executable"]),
  ]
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
