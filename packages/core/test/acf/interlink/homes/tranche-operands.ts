// CP-ocp-115: bounded operands for the commissioned K plan runs. No I/O or launch on import.
import { createHash } from "node:crypto"
import { initialCases, type InitialSuite } from "../../../../../cli/script/interlink-homes-suites"
import { s74PromptDelay } from "../../../../../cli/script/interlink-homes-first-prompt"
import { H2D_CHECK_MS, H2D_FINAL_SCAN_MARGIN_MS, plans, type Arg, type Args, type Cut, type Home as PlannedHome, type Plan, type Step } from "../peer/h/plans"
import type { Observation } from "../peer/h/verdicts"
import type { Outbox } from "../peer/h/read"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import type { Side } from "./model"

export { initialCases, type InitialSuite }
type FixtureSession = { readonly side: Side; readonly id: string }
type ResolvedArg = string | number | boolean

/** S74's probes, in K's plan order: the native local start's first prompt, then the peer start's session. */
export const s74LocalProbes: readonly string[] = ["local.held", "local.linked", "local.after"]
export const s74PeerProbes: readonly string[] = ["peer.held", "peer.linked", "peer.after"]

const failureFacts = {
  "a.prepass.failed": { case: initialCases["h-nh1-failed"], cut: "k.branch.after-prepass", hits: 2 },
  "a.storage.failed": { case: initialCases["h-nh1-recovered"], cut: "k.branch.after-storage", hits: 1 },
} as const

export function failureFact(name: string) {
  if (name !== "a.prepass.failed" && name !== "a.storage.failed")
    throw new Error(`Uncommissioned plan fact ${name}`)
  return { name, ...failureFacts[name] }
}

export function initialSuite(input: string): input is InitialSuite {
  return Object.hasOwn(initialCases, input)
}

export function selectedSide(home: PlannedHome): Side {
  if (home === "a" || home === "b" || home === "copy") return home
  throw new Error("No such planned home")
}

/** K's three plans that copy a stopped home into a third, `copy` (K-FI-NH10, its exposed items, END-COPY-OWNER). */
export function copyCase(name: Plan["case"]) {
  return name === "K-FI-NH10" || name === "K-FI-NH10 exposed" || name === "K-FI-END-COPY-OWNER"
}

export function listenerLossSide(name: Plan["case"]): Side | undefined {
  if (name === "K-FI-NH11 (h)") return "a"
  if (name === "K-FI-NH11 (i)" || name === "K-FI-NH11 (i) control" || name === "K-FI-R1M1 restart") return "b"
}

export function isR1m1(name: Plan["case"]) {
  return name === "K-FI-R1M1 restart" || name === "K-FI-R1M1 no candidate" || name === "K-FI-R1M1 no change"
}

export function isH2d(name: Plan["case"]) {
  return name === "K-FI-H2d off" || name === "K-FI-H2d linked" || name === "K-FI-H2d held" || name === "K-FI-H2d control"
}

export function waitingCase(name: Plan["case"]) {
  if (name === "K-H-WAITING") return "end"
  if (name === "K-H-WAITING control") return "control"
  if (name === "K-H-WAITING restored") return "restored"
}

export function windowMarks(name: Plan["case"]) {
  if (isH2d(name)) return [name === "K-FI-H2d control" ? "idle" : "after"]
  switch (waitingCase(name)) {
    case "end": return ["armed", "after"]
    case "control": return ["idle"]
    case "restored": return ["resolved"]
    default: return []
  }
}

export function windowPlan(name: Plan["case"], mark: string) {
  if (!windowMarks(name).includes(mark)) return
  const brief = mark === "armed" || mark === "resolved"
  const counts: Readonly<Record<string, string>> = mark === "armed" ? { "armed.reads": "n.store.validity-return" }
    : mark === "resolved" ? { admits: "il.admit.after-enqueue" }
    : { [`${mark}.wakes`]: "k.worker.after-scan", [`${mark}.reads`]: "n.store.validity-return" }
  return {
    side: isH2d(name) ? "a" as const : "b" as const,
    sleep: brief ? 2 * H2D_CHECK_MS + H2D_FINAL_SCAN_MARGIN_MS : 3 * H2D_CHECK_MS,
    counts,
  }
}

function validateWindows(plan: Plan) {
  const marks = plan.steps.flatMap((step) => step.step === "mark" ? [step.as] : [])
  if (marks.join(" ") !== windowMarks(plan.case).join(" ")) throw new Error("Unexpected scoped fixture marks")
  for (const name of marks) {
    const expected = windowPlan(plan.case, name)!
    const index = plan.steps.findIndex((step) => step.step === "mark" && step.as === name && step.home === expected.side)
    const [resolve, ...rest] = plan.steps.slice(index + 1)
    const [elapse, clock, ...tail] = name === "resolved" ? rest : [resolve, ...rest]
    const earlyCount = name === "armed" ? clock : undefined
    if (index < 0 || elapse?.step !== "elapse" || elapse.ms !== expected.sleep ||
      (name === "resolved" && (resolve?.step !== "conflict" || resolve.home !== "a" || resolve.action !== "resolve" || resolve.as !== "valid")) ||
      (name === "armed" ? earlyCount?.step !== "count" : clock?.step !== "clock" || clock.as !== `${name}.end`))
      throw new Error("Expected the named mark, bounded delay and exact end of the fixture window")
    const counts = Object.entries(expected.counts)
    const observed = name === "armed" ? [earlyCount] : tail.slice(0, counts.length)
    if (counts.some(([as, nameCut], i) => {
      const step = observed[i]
      return step?.step !== "count" || step.home !== expected.side || step.as !== as || step.since !== name || step.cut !== nameCut
    })) throw new Error("Fixture window counters do not match their named cut and home")
    if (name === "after" || name === "idle") {
      const [own, stop] = tail.slice(counts.length)
      const session = expected.side === "a" ? "a.caller" : name === "idle" ? "b.r" : "b.view"
      if (own?.step !== "call" || own.home !== expected.side || own.session !== session || own.as !== `${name}.own` ||
        own.tool !== "session_status" || Object.keys(own.args).length || stop?.step !== "stop" || stop.home !== expected.side)
        throw new Error("Expected the same home's final own links view before stopping")
    }
  }
}

export function isH2b(name: Plan["case"]) {
  return name === "K-FI-H2b open" || name === "K-FI-H2b closed"
}

export function isCheck1(name: Plan["case"]) {
  return name === "K-H-CHECK-1" || name === "K-H-CHECK-1 control"
}

export function receiverCrashCut(name: Plan["case"]) {
  if (name === "K-FI-S72 fenced") return "k.end.after-fence"
  if (name === "K-FI-S72" || name === "K-FI-S72 control" || isH2b(name) || isCheck1(name)) return "k.tx.before-commit"
}

export function wakeBoot(name: Plan["case"]): (Cut & { readonly hits: number }) | undefined {
  switch (name) {
    case "K-FI-RK2c": return { cut: "k.branch.after-prepass", action: "fail", fire: "once", hits: 1 }
    case "K-FI-RK2c every": return { cut: "k.branch.after-prepass", action: "fail", fire: "every", hits: 2 }
    case "K-FI-RK2c resume step": return { cut: "k.resume.before-gate", action: "fail", fire: "once", hits: 1 }
    case "K-FI-RK2c shutdown": return { cut: "k.branch.after-prepass", action: "hold", fire: "once", hits: 1 }
  }
}

/**
 * K's downgrade plans (CP-ocp-113 §15.1): the pre-K boot's permit. `checked`: only after K's own downgrade predicate
 * reads allowed on B's last K-aware boot (`downgradeAllowed`, the plan's `b.done`). `bypass`: a labelled unsafe boot the
 * plan exists to show (R1H2's hazard: the crash state is real; K-CTL-6: CP-ocp-115 §5's labelled bypass).
 */
export function preKPermit(name: Plan["case"]) {
  switch (name) {
    case "K-FI-R1H2": case "K-FI-NH4 (p)": return "checked" as const
    case "K-FI-R1H2 hazard": case "K-CTL-6": return "bypass" as const
  }
}

/** R1H2's family and NH4 (p): B is retired with the stopped retirement helper while A runs, or after A stopped. */
export function downgradeFamily(name: Plan["case"]) {
  return preKPermit(name) !== undefined || name === "K-FI-R1H2 done"
}

/** Exact fixture/cut identities, not a general kill capability. */
export function plannedCrash(name: Plan["case"]) {
  const receiver = receiverCrashCut(name)
  if (receiver) return { home: "b", cut: receiver } as const
  // R1H2's crashed prefix: A's start reserved at B, which dies at its finisher's authorization (K's pendingStart).
  if (name === "K-FI-R1H2" || name === "K-FI-R1H2 hazard") return { home: "b", cut: "k.tx.before-commit" } as const
  if (name === "K-FI-S74") return { home: "a", cut: "k.tx.before-commit" } as const
  if (name === "K-FI-S75") return { home: "b", cut: "k.report.before-write" } as const
  if (wakeBoot(name)) return { home: "a", cut: "il.admit.after-enqueue" } as const
  // NH10's exposed items: A dies after u's claim commits, before any byte; its copy finds u in flight.
  if (name === "K-FI-NH10 exposed") return { home: "a", cut: "k.claim.after-commit" } as const
}

/** Resolve the intended uncreated session from K's stopped reservation, not a live typed read or title search. */
type KSnapshot = Observation["rows"][string]
type ReservationRows = {
  readonly peerRows: readonly Pick<KSnapshot["peerRows"][number],
    "id" | "peer_service" | "created" | "created_at" | "admitted" | "state" | "recipient_session">[]
  readonly receipts: readonly Pick<KSnapshot["receipts"][number], "id" | "peer_service" | "decision" | "kind">[]
}
export function stoppedReservation(rows: ReservationRows | undefined, item: string, sender: string) {
  const row = rows?.peerRows.find((value) => value.id === item && value.peer_service === sender)
  const receipt = rows?.receipts.find((value) => value.id === item && value.peer_service === sender)
  if (receipt?.decision !== "pending" || receipt.kind !== "start" || row?.created !== true || row.created_at !== null ||
      row.admitted !== "pending" || row.state !== "open" || !/^ses_[A-Za-z0-9_-]+$/.test(row.recipient_session))
    throw new Error("Invalid reservation fixture: exact stopped pending start was not left by the receiver cut")
  return row.recipient_session
}

/**
 * The ordered milestones of a plan whose timing or fences matter: boots, stops, reads, delays (with their length),
 * clocks, guard holds, cut holds, counts, kills, N fixtures and status waits (with their predicate). A validator
 * compares this subsequence, so a delay moved, shortened or detached from the fence it brackets is refused.
 */
export function milestones(plan: Plan) {
  return plan.steps.flatMap((step) => {
    switch (step.step) {
      case "start": return [`start:${step.home}${step.as ? `:${step.as}` : ""}`]
      case "stop": return [`stop:${step.home}`]
      case "read": return [`read:${step.home}:${step.as}`]
      case "elapse": return [`elapse:${step.ms}`]
      case "clock": return [`clock:${step.as}`]
      case "store-hold": case "store-release": return [`${step.step}:${step.as}`]
      case "reached": case "release": return [`${step.step}:${step.home}:${step.cut}`]
      case "count": return [`count:${step.home}:${step.cut}:${step.as}${step.since ? `:${step.since}` : ""}`]
      case "killed": return [`killed:${step.home}:${step.cut}`]
      case "n-fixture": return [`n-fixture:${step.of}`]
      case "until": return [`until:${step.home}:${step.as ?? ""}:${JSON.stringify(step.until)}`]
      default: return []
    }
  }).join(",")
}

/**
 * H2c's durations and bounds are wall-clock differences: K bins rows by wall time between a phase's `begin` and
 * `done`, compares the exchanges' `start`-`end` spans, and judges the held task's retry against `held.window` plus the
 * first retry step on A's stored wall times. A phase whose wall and monotonic span differ beyond the tolerance, over
 * its exchange or over the whole phase, had its wall clock stepped: its comparison is inconclusive, never scored.
 */
export function steppedExchange(facts: Readonly<Record<string, unknown>>, tolerance: number) {
  const read = (key: string) => {
    const value = facts[key]
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Missing H2c clock ${key}`)
    return value
  }
  for (const phase of ["free", "held"] as const)
    for (const [from, to] of [["start", "end"], ["begin", "done"]] as const) {
      const wall = read(`${phase}.${to}`) - read(`${phase}.${from}`)
      const mono = read(`${phase}.${to}.mono`) - read(`${phase}.${from}.mono`)
      if (mono < 0 || Math.abs(wall - mono) > tolerance) return { phase, span: `${from}-${to}`, wall, mono }
    }
}

/**
 * K-FI-H2c's exact reply cues at K's `3476394fc7`: the home that answers each, whether with a tool call, and the input
 * it answers, by its exact sender session (`from`, on `fromSide`; `remote` when it crosses homes, so its header carries
 * the sender home's clock) and, for a return, the task it names (`task`, an alias the plan records). B's local
 * exchange: x tasks y, y returns to x, x messages y. The added row: A's `c` tasks B's `h`, which returns to `c`; A's
 * `d` messages `h`; A's own prompt starts the task's turn and is no peer input.
 */
export type H2cCue = {
  readonly phase: "free" | "held"
  readonly side: "a" | "b"
  readonly tool: boolean
  readonly input?: {
    readonly kind: "task" | "return" | "message"
    readonly from: string
    readonly fromSide: "a" | "b"
    readonly remote: boolean
    readonly task?: string
  }
}
export function h2cCue(text: string): H2cCue | undefined {
  const begin = /^Fixture begin H2c (free|held)$/.exec(text)
  if (begin) return { phase: begin[1] as H2cCue["phase"], side: "a", tool: true }
  const match = /^Fixture H2c (free|held) (task|back|note|peer task|peer back|late note)$/.exec(text)
  if (!match) return
  const phase = match[1] as H2cCue["phase"]
  const local = (kind: "task" | "return" | "message", from: string, task?: string) =>
    ({ kind, from: `b.${phase}.${from}`, fromSide: "b" as const, remote: false, ...(task ? { task } : {}) })
  switch (match[2]) {
    case "task": return { phase, side: "b", tool: true, input: local("task", "x") }
    case "back": return { phase, side: "b", tool: false, input: local("return", "y", `${phase}.task`) }
    case "note": return { phase, side: "b", tool: false, input: local("message", "x") }
    case "peer task": return { phase, side: "b", tool: true, input: { kind: "task", from: `a.${phase}.c`, fromSide: "a", remote: true } }
    case "peer back": return { phase, side: "a", tool: false,
      input: { kind: "return", from: `b.${phase}.h`, fromSide: "b", remote: true, task: `${phase}.peer` } }
    default: return { phase, side: "b", tool: false, input: { kind: "message", from: `a.${phase}.d`, fromSide: "a", remote: true } }
  }
}

/** What the controller holds when an H2c clock is taken. */
export type H2cClockState = {
  readonly running: { readonly a: boolean; readonly b: boolean }
  /** The run's registry guard is held now. */
  readonly guard: boolean
  /** A's first claim is held at `k.claim.after-commit` now. */
  readonly claim: boolean
  readonly recorded: (fact: string) => boolean
  readonly status: (name: string) => boolean
}
/**
 * One of K-FI-H2c's phase clocks, taken where the plan puts it: its phase's own, after the one before it, with both
 * homes running, links read on both before `begin` and again before `done`, A's first claim held at `window` only,
 * and the guard held at the held phase's `window`, `start` and `end` only (and released before its `done`), never in
 * the free phase. Undefined is that place; otherwise what is out of place.
 */
export function h2cClockProblem(as: string, state: H2cClockState) {
  const match = /^(free|held)\.(begin|window|start|end|done)$/.exec(as)
  if (!match) return "not one of H2c's phase clocks"
  const [, phase, mark] = match as unknown as [string, "free" | "held", "begin" | "window" | "start" | "end" | "done"]
  if (state.recorded(as)) return "already taken"
  if (!state.running.a || !state.running.b) return "both homes must be running"
  const previous = { begin: phase === "held" ? "free.done" : undefined, window: `${phase}.begin`, start: `${phase}.window`,
    end: `${phase}.start`, done: `${phase}.end` }[mark]
  if (previous !== undefined && !state.recorded(previous)) return `it follows ${previous}`
  if (mark === "begin" && !(state.status(`${phase}.a.linked`) && state.status(`${phase}.b.linked`)))
    return "both homes' links read on first"
  if (mark === "done" && !(state.status(`${phase}.a.after`) && state.status(`${phase}.b.after`)))
    return "both homes' links read on again first"
  if (state.claim !== (mark === "window")) return mark === "window" ? "A's first claim must be held" : "A's first claim must not be held"
  const guarded = phase === "held" && (mark === "window" || mark === "start" || mark === "end")
  if (state.guard !== guarded) return guarded ? "the guard must be held" : "no guard may be held"
  if (phase === "held" && mark === "done" && !state.recorded("guard.released.at")) return "the guard's release is recorded first"
}

/**
 * N's passive delivered notice for an owned item accepted after more than one counted attempt (`peer/dispatch.ts:620-624`),
 * as `allowPassive` matches it (`model.ts` `passiveAt`): the body's exact text around its one native time and minute
 * count (`text.ts` `outcome.delivered`), for `task` to the peer labelled `label`.
 */
export function deliveredNoticeLayout(task: string, label: string) {
  const time = InterlinkText.localTime(0)
  const [before, one, ...extra] = InterlinkText.peer.outcome.delivered(task, label, 0, 0).split(time)
  const [, seven] = InterlinkText.peer.outcome.delivered(task, label, 0, -7 * 60_000).split(time)
  const between = one?.slice(0, one.indexOf("1")) ?? ""
  const after = one?.slice(one.indexOf("1") + 1) ?? ""
  if (!before || !one || extra.length || !between || !after || seven !== `${between}7${after}`)
    throw new Error("Unexpected exact native delivered-notice layout")
  return { before, between, after }
}

/** A's stopped outbox fields K-FI-H2c's retry is judged from. */
export type H2cTaskRow = Pick<Outbox, "id" | "attempts" | "first_sent_at" | "last_attempt_at" | "next_attempt_at" | "decided_at" |
  "delivery" | "last_observation" | "told" | "time_created">
export type H2cFirstReading = {
  readonly read: { readonly at: number; readonly mono: number }
  readonly row: Pick<Outbox, "id" | "local_session" | "local_message" | "local_call" | "attempts" | "delivery" | "in_flight" |
    "first_sent_at" | "last_attempt_at" | "next_attempt_at" | "last_observation">
}
export type H2cClaimHit = { readonly at: number; readonly mono: number; readonly sequence: number; readonly action: string }
/** One phase's raw inputs to the added row's record, as the controller observed them. */
export type H2cPhaseInput = {
  readonly task?: H2cTaskRow
  /** B's stopped receipt for the task (`time_created`). */
  readonly receivedAtB?: number
  /** Every `k.claim.after-commit` on A's carrier stream inside the phase's fences, or why they could not be read. */
  readonly claims: { readonly hits: readonly H2cClaimHit[] } | { readonly problem: string }
  /** The held task's live reading just before the guard's release (`h2cFirstAttempt`). */
  readonly first?: H2cFirstReading
  readonly inTurn?: { readonly state: string; readonly delivery: unknown }
}

/** A derived value: its formula, each input it read (by name, with its value), and null when any input is absent. */
function derived(formula: string, terms: Readonly<Record<string, number | null | undefined>>, compute: (terms: Record<string, number>) => number) {
  const known = Object.values(terms).every((value) => typeof value === "number" && Number.isFinite(value))
  return { value: known ? compute(terms as Record<string, number>) : null, formula,
    from: Object.fromEntries(Object.entries(terms).map(([name, value]) => [name, value ?? null])) }
}

/**
 * K-FI-H2c's added row's raw times, so its retry bound can be re-judged without rerunning (the co-owner's form,
 * 2026-11-29: delivered at the first retry attempt due after the release, within that attempt's due time plus the
 * slack). Pure; never throws for absent inputs: each is recorded as null, with what it would have been read from.
 *
 * Due times: `dueFloor` is the verdict's (`held.window` + `retrySteps[0]`); the refused attempt's observation follows
 * the window's clock, so the product's own due time is at or after it. A's stored `next_attempt_at` is that own due
 * time: the refused attempt's `notSent` sets it (`peer/dispatch.ts:628-637`, `peer/scope.ts:297-303`: its observation
 * time plus `retrySteps[0]`, never before a peer's `retryAfter`), and the accepting attempt leaves it (`:584-626`).
 * Only a contact that brings the scope's owed attempts forward rewrites it first (`peer/reconcile.ts:111-125,151`).
 * The held phase's live reading keeps the refused attempt's own observation, which acceptance overwrites.
 */
export function h2cAddedRow(facts: Readonly<Record<string, unknown>>, phases: Readonly<Record<"free" | "held", H2cPhaseInput>>,
    retryStepMs: number, slackMs: number) {
  const fact = (name: string) => {
    const value = facts[name]
    return typeof value === "number" && Number.isFinite(value) ? value : null
  }
  const [heldAt, releasedAt] = [fact("guard.held.at"), fact("guard.released.at")]
  const phase = (name: "free" | "held") => {
    const input = phases[name]
    const task = input.task
    const clocks = Object.fromEntries(["begin", "window", "start", "end", "done"].map((mark) => [mark, fact(`${name}.${mark}`)]))
    const window = clocks.window
    const dueFloor = window === null ? null : window + retryStepMs
    const stored = task ? { attempts: task.attempts, first_sent_at: task.first_sent_at, last_attempt_at: task.last_attempt_at,
      next_attempt_at: task.next_attempt_at, decided_at: task.decided_at, delivery: task.delivery, last_observation: task.last_observation,
      told: task.told, time_created: task.time_created } : null
    const observed = input.first?.row.last_observation?.at
    const held = name === "held"
    return {
      clocks,
      task: task ? { id: task.id, stored, receivedAtB: input.receivedAtB ?? null } : { missing: "A's stopped outbox row for the task" },
      inTurn: input.inTurn ?? null,
      claims: "hits" in input.claims
        ? { cut: "k.claim.after-commit", count: input.claims.hits.length,
            hits: input.claims.hits.map(({ at, mono, sequence, action }) => ({ at, mono, cutSequence: sequence, action })) }
        : { cut: "k.claim.after-commit", problem: input.claims.problem },
      first: input.first ?? null,
      derived: {
        ...(held ? {
          windowSpanMs: derived("guard.released.at - guard.held.at", { "guard.released.at": releasedAt, "guard.held.at": heldAt },
            (t) => t["guard.released.at"]! - t["guard.held.at"]!),
          releaseToAcceptanceMs: derived("decided_at - guard.released.at", { decided_at: task?.decided_at, "guard.released.at": releasedAt },
            (t) => t.decided_at! - t["guard.released.at"]!),
          releaseBeforeDueFloorMs: derived("dueFloor - guard.released.at", { dueFloor, "guard.released.at": releasedAt },
            (t) => t.dueFloor! - t["guard.released.at"]!),
        } : {}),
        pickupAttempt: { value: task?.attempts ?? null, formula: "stored attempts", from: { attempts: task?.attempts ?? null } },
        dueFloor: derived(`${name}.window + retrySteps[0]`, { [`${name}.window`]: window, "retrySteps[0]": retryStepMs },
          (t) => t[`${name}.window`]! + t["retrySteps[0]"]!),
        claimDelayAfterDueFloorMs: derived("last_attempt_at - dueFloor", { last_attempt_at: task?.last_attempt_at, dueFloor },
          (t) => t.last_attempt_at! - t.dueFloor!),
        acceptanceAfterDueFloorMs: derived("decided_at - dueFloor", { decided_at: task?.decided_at, dueFloor },
          (t) => t.decided_at! - t.dueFloor!),
        claimDelayAfterStoredDueMs: derived("last_attempt_at - next_attempt_at", { last_attempt_at: task?.last_attempt_at,
          next_attempt_at: task?.next_attempt_at }, (t) => t.last_attempt_at! - t.next_attempt_at!),
        acceptanceAfterStoredDueMs: derived("decided_at - next_attempt_at", { decided_at: task?.decided_at,
          next_attempt_at: task?.next_attempt_at }, (t) => t.decided_at! - t.next_attempt_at!),
        refusedObservedFromStoredDue: derived("next_attempt_at - retrySteps[0] (exact only without retryAfter or a forward)",
          { next_attempt_at: task?.next_attempt_at, "retrySteps[0]": retryStepMs }, (t) => t.next_attempt_at! - t["retrySteps[0]"]!),
        ...(held ? {
          storedDueAfterDueFloorMs: derived("next_attempt_at - dueFloor", { next_attempt_at: task?.next_attempt_at, dueFloor },
            (t) => t.next_attempt_at! - t.dueFloor!),
          liveRefusedObservedAt: { value: typeof observed === "number" ? observed : null,
            formula: "the live reading's last_observation.at", from: { "first.row.last_observation.at": typeof observed === "number" ? observed : null } },
          liveDueEqualsStored: { value: input.first && task ? input.first.row.next_attempt_at === task.next_attempt_at : null,
            formula: "first.row.next_attempt_at === stored next_attempt_at (false: the due time moved after the release)",
            from: { "first.row.next_attempt_at": input.first?.row.next_attempt_at ?? null, next_attempt_at: task?.next_attempt_at ?? null } },
        } : {}),
      },
    }
  }
  return {
    clocks: "Epoch ms on this host's wall clock: phase clocks and guard times from the controller and its guard holder, stored "
      + "times from each home's own process; `mono` is each process's own monotonic ms and compares only within it",
    retryStepMs, slackMs, guard: { heldAt, releasedAt },
    phases: { free: phase("free"), held: phase("held") },
  }
}

/**
 * The held phase's first attempt, read live just before the guard's release (K-H-PASSIVE's `waitForFirstNoSend`
 * shape): claimed once, its claim cleared, still owed, and N's pre-send answer `notSent` (`network/transport.ts:915`,
 * `peer/dispatch.ts:628-637`). Undefined is that shape; otherwise how it differs.
 */
export function firstAttemptRefusal(row: {
  readonly attempts: number; readonly delivery: string; readonly in_flight: number | null
  readonly last_observation: Record<string, unknown> | null
}) {
  const observed = row.last_observation?.type
  if (row.attempts === 1 && row.in_flight === null && row.delivery === "owed" && observed === "notSent") return
  return `attempts ${row.attempts}, delivery ${row.delivery}, in flight ${row.in_flight ?? "none"}, last observation ${String(observed ?? "none")}`
}

const linkedPair = (plan: Plan) => plan.setup.a?.state === "linked" && plan.setup.b?.state === "linked"

/** Every step strictly between a phase's start and end clocks, projected with its home, session, tool, kind and alias. */
export function h2cExchange(plan: Plan, phase: "free" | "held") {
  const start = plan.steps.findIndex((step) => step.step === "clock" && step.as === `${phase}.start`)
  const end = plan.steps.findIndex((step) => step.step === "clock" && step.as === `${phase}.end`)
  if (start < 0 || end <= start) return ""
  return plan.steps.slice(start + 1, end).map((step) => {
    if (step.step === "call") return `call:${step.home}:${step.session}:${step.tool}:${String((step.args as { kind?: unknown }).kind)}:${step.as}`
    if (step.step === "settle") return `settle:${step.home}:${step.session}`
    return step.step
  }).join(",")
}

/** Check 1: the reserved start killed at B, A stopped, the one profile end, then B's one plain boot (the control's under the guard). */
export function validateCheck1(plan: Plan, control: boolean) {
  const fixture = plan.steps.filter((step) => step.step === "n-fixture")
  const reserved = "reached:b:k.tx.before-commit,release:b:k.tx.before-commit,killed:b:k.tx.before-commit,stop:a,n-fixture:a,"
  const expected = control
    ? `${reserved}store-hold:guard,start:b,until:b:b.off:{"links":"links-off"},store-release:guard,elapse:10000,stop:b,read:b:b`
    : `${reserved}start:b,until:b:b.on:{"links":"on"},until:b::{"scopes":"ended"},stop:b,read:b:b`
  if (!linkedPair(plan) || fixture.length !== 1 || fixture[0]?.name !== "later-profile-end" || fixture[0].of !== "a" ||
      milestones(plan) !== expected || plan.steps.some((step) => step.step === "start" && step.boot !== undefined))
    throw new Error("Expected check 1's exact stopped profile end and B's one later boot")
}

/** Check 2: one A boot holding N's home lease once; 3 s and the held count inside the hold; links on, then the after count. */
export function validateCheck2(plan: Plan) {
  const boots = plan.steps.flatMap((step) => step.step === "start" ? [step] : [])
  const rule = boots[0]?.boot?.cuts?.[0]
  if (plan.setup.a?.state !== "enrolled-stopped" || plan.setup.b?.state !== "linked" || boots.length !== 1 ||
      boots[0]?.boot?.cuts?.length !== 1 || rule?.cut !== "n.lease.acquired" || rule.action !== "hold" || rule.fire !== "once" ||
      Object.keys(boots[0].boot).length !== 1 ||
      milestones(plan) !== "start:a,reached:a:n.lease.acquired,elapse:3000,count:a:k.branch.after-storage:held.storage," +
        `release:a:n.lease.acquired,until:a:linked.own:{"links":"on"},count:a:k.branch.after-storage:after.storage,stop:a,read:a:a`)
    throw new Error("Expected CHECK-2's one lease-held A boot, its window and count inside the hold, then links on and the after count")
}

/** Every step of a downgrade plan, projected with the operands the adapter acts on. Nothing is skipped. */
export function downgradeSteps(plan: Plan) {
  return plan.steps.map((step) => {
    switch (step.step) {
      case "start": {
        const { build, cuts, ...rest } = step.boot ?? {}
        if (Object.keys(rest).length || step.as !== undefined) return `start:${step.home}:unexpected`
        return `start:${step.home}${build ? `:${build}` : ""}${(cuts ?? []).map((cut) => `:${cut.cut}/${cut.action}/${cut.fire}`).join("")}`
      }
      case "stop": return `stop:${step.home}${step.whileHeld ? ":held" : ""}`
      case "read": return `read:${step.home}:${step.as}`
      case "elapse": return `elapse:${step.ms}`
      case "reached": case "release": case "killed": return `${step.step}:${step.home}:${step.cut}`
      case "arm": return `arm:${step.home}:${step.cut.cut}/${step.cut.action}/${step.cut.fire}`
      case "session": return `session:${step.home}:${step.as}`
      case "reply": return `reply:${step.home}:${step.to}:${"tool" in step.with ? `tool:${step.with.as}` : "text"}${step.hold ? ":hold" : ""}`
      case "prompt": return `prompt:${step.home}:${step.session}:${step.text}`
      case "settle": return `settle:${step.home}:${step.session}`
      case "unhold": return `unhold:${step.home}:${step.to}`
      case "stop-session": return `stop-session:${step.home}:${step.session}`
      case "helper": return `helper:${step.home}:${step.action}:${step.as}${step.background || step.when ? ":unexpected" : ""}`
      case "revert": return `revert:${step.home}:${step.session}:${step.action}${step.action === "stage" ? `:${step.at}` : ""}`
      case "call": {
        const args = step.args as Record<string, unknown>
        // An Interlink send by its kind; a read-only status call by its whole canonical arguments.
        const what = step.tool === "interlink" ? `${String(args.kind)}${"target_project" in args ? ":start" : ""}` : canonicalText(args)
        return `call:${step.home}:${step.session}:${step.tool}:${what}:${step.as}`
      }
      case "until": return `until:${step.home}:${step.session}:${step.as ?? ""}:${JSON.stringify(step.args)}:${JSON.stringify(step.until)}`
      // H2c's guard window.
      case "store-hold": case "store-release": return `${step.step}:${step.as}`
      // The copy plans' own steps.
      case "clock": return `clock:${step.as}`
      case "copy": return `copy:${step.from}:${step.to}`
      case "notices":
        return `notices:${step.home}:${step.session}:${step.item ?? ""}:${step.contains}:${step.as}`
      default: return `${step.step}:unexpected`
    }
  })
}

function canonicalText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalText).join(",")}]`
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value).sort().flatMap((key) => {
      const item = (value as Record<string, unknown>)[key]
      return item === undefined ? [] : [`${JSON.stringify(key)}:${canonicalText(item)}`]
    }).join(",")}}`
  return JSON.stringify(value)
}

/**
 * Every behaviour-bearing operand of a downgrade plan (its case, setup and every step's full operands: call targets and
 * prompts, reply tools, arguments and texts, holds, windows, bounds), digested with only documentary `why` removed.
 */
export function downgradeBehaviour(plan: Plan) {
  const steps = plan.steps.map((step) => {
    const { why: _why, ...operands } = step as Step & { readonly why?: string }
    return operands
  })
  return createHash("sha256").update(canonicalText({ case: plan.case, setup: plan.setup, steps })).digest("hex")
}

/** K's `crashed` prefix: A's start reserved at B, B killed at its finisher's authorization, then B retired. */
const crashedSteps = [
  "session:a:a.caller",
  "arm:b:k.tx.before-commit/hold/once",
  "reply:a:Fixture begin s:tool:s",
  "prompt:a:a.caller:Fixture begin s",
  "reached:b:k.tx.before-commit",
  "arm:b:k.tx.before-commit/kill/once",
  "release:b:k.tx.before-commit",
  "killed:b:k.tx.before-commit",
  "settle:a:a.caller",
  "read:b:b.before",
  "helper:b:retire:retirement",
]
const peersDone = 'until:b:b.view:b.done:{"mode":"peers"}:{"completion":"done"}'
const accepted = (task: string) => `until:a:a.caller::{"mode":"task","task":{"item":"${task}"}}:{"delivery":"accepted"}`
/** K's downgrade plans as reviewed against this adapter, step by step. A changed plan is refused, not adapted. */
const downgradePlans: Partial<Record<Plan["case"], readonly string[]>> = {
  "K-FI-R1H2": [
    ...crashedSteps,
    "start:b:k.end.after-fence/hold/once",
    "reached:b:k.end.after-fence",
    "session:b:b.view",
    'call:b:b.view:session_status:{"mode":"peers"}:b.proof.held',
    "release:b:k.end.after-fence",
    peersDone, "stop:b", "read:b:b.k",
    "start:b:pre-K", "elapse:10000", "stop:b", "read:b:b.prek",
  ],
  "K-FI-R1H2 hazard": [
    ...crashedSteps,
    "reply:b:Fixture R1H2 start:text",
    "start:b:pre-K", "elapse:10000", "stop:b", "read:b:b.prek",
  ],
  "K-FI-R1H2 done": [
    "session:a:a.caller",
    "reply:b:Fixture R1H2 done start:text",
    "call:a:a.caller:interlink:task:start:s",
    accepted("s"),
    "stop:a", "stop:b",
    "helper:b:retire:retirement",
    "start:b", "session:b:b.view", peersDone, "stop:b", "read:b:b",
  ],
  "K-FI-NH4 (p)": [
    "session:a:a.caller", "session:b:b.r",
    "reply:b:Fixture NH4 first:text",
    "prompt:b:b.r:Fixture NH4 first",
    "settle:b:b.r",
    "revert:b:b.r:stage:Fixture NH4 first",
    "call:a:a.caller:interlink:message:m",
    "elapse:5000",
    "revert:b:b.r:commit",
    "settle:b:b.r",
    "stop:b", "read:b:b.before",
    "helper:b:retire:retirement",
    "start:b", "session:b:b.view", peersDone, "stop:b", "read:b:b.k",
    "start:b:pre-K", "elapse:10000", "stop:b", "read:b:b.prek",
  ],
  "K-CTL-6": [
    "session:a:a.caller", "session:b:b.h",
    "reply:b:Fixture CTL6 task:text",
    "call:a:a.caller:interlink:task:t",
    "settle:b:b.h",
    accepted("t"),
    "stop:b",
    "start:b:pre-K",
    "reply:b:Fixture CTL6 busy:text:hold",
    "prompt:b:b.h:Fixture CTL6 busy",
    "stop-session:b:b.h",
    "unhold:b:Fixture CTL6 busy",
    "stop:b", "read:b:b.prek",
    "start:b",
    'until:a:a.caller::{"mode":"task","task":{"item":"t"}}:{"task":"stopped"}',
    "stop:b", "read:b:b", "stop:a", "read:a:a",
  ],
}

/**
 * K's downgrade plans: the exact step sequence this adapter was reviewed against, both homes linked (NH4 (p)'s B with
 * its 3 s sample age only), and the pre-K boot only where the plan's permit allows it.
 */
/** The reviewed plans' behaviour digests (`downgradeBehaviour`) at K's `4a60266ed9`: any changed operand is refused. */
const downgradeDigests: Partial<Record<Plan["case"], string>> = {
  "K-FI-R1H2": "50484583695187f31658d28ecea3de7696548ed147b7766bdd3a5899c61f1e2c",
  "K-FI-R1H2 hazard": "469b647a758d705bd6799786fb0ba88102831922a0b03a0b2642c75226f81bef",
  "K-FI-R1H2 done": "b3233fb5831586c80d2dafd04160651a98c8745e5c00a785d7e12eb3bfd02f07",
  "K-FI-NH4 (p)": "2fe4faf5d7bb66a5751806b0f1f866205f1d6a67d6bbc672a8ca15b45c2cd037",
  "K-CTL-6": "4a85da56c51da1f8a357062e2c1ef918a6738f753bfb1acb4146b7c57f1a9ddc",
}

export function validateDowngrade(plan: Plan) {
  if (downgradeBehaviour(plan) !== downgradeDigests[plan.case])
    throw new Error(`K's downgrade plan ${plan.case} differs in a behaviour-bearing operand from the plan this adapter was reviewed against`)
  const expected = downgradePlans[plan.case]
  const setupB = plan.setup.b
  const nh4 = plan.case === "K-FI-NH4 (p)"
  const sampleAge = setupB?.state === "linked" ? setupB.boot?.settings?.peer?.sampleAgeMs : undefined
  if (!expected || !linkedPair(plan) || plan.setup.a?.boot !== undefined ||
      (nh4 ? setupB?.state !== "linked" || Object.keys(setupB.boot ?? {}).join() !== "settings" ||
        Object.keys(setupB.boot?.settings ?? {}).join() !== "peer" || Object.keys(setupB.boot?.settings?.peer ?? {}).join() !== "sampleAgeMs" ||
        sampleAge !== 3_000 : setupB?.boot !== undefined))
    throw new Error("Expected one of K's reviewed downgrade plans on a plainly linked pair")
  if (downgradeSteps(plan).join("\n") !== expected.join("\n"))
    throw new Error(`K's downgrade plan ${plan.case} differs from the step sequence this adapter was reviewed against`)
}

/** K's three copy plans as wired against this adapter, at K's `7bf700a0ed`, step by step. */
const copyPlans: Partial<Record<Plan["case"], readonly string[]>> = {
  "K-FI-END-COPY-OWNER": [
    "session:a:a.caller", "session:b:b.holder",
    "reply:b:Fixture owner:text",
    "call:a:a.caller:interlink:task:t",
    "settle:b:b.holder",
    accepted("t"),
    "stop:b", "copy:b:copy", "helper:copy:enroll:enrolment", "start:b",
    "reply:copy:the task belongs to the home that accepted it:text",
    "start:copy",
    'until:copy:b.holder::{"mode":"peers"}:{"scopes":"ended","cause":"copy"}',
    "reply:a:Fixture owner back:text",
    "call:b:b.holder:interlink:return:return",
    'until:a:a.caller::{"mode":"task","task":{"item":"t"}}:{"task":"returned"}',
    "settle:a:a.caller",
    "stop:copy", "read:copy:copy", "stop:b", "read:b:b", "stop:a", "read:a:a",
  ],
  "K-FI-NH10": [
    "session:a:a.holder", "session:a:a.caller", "session:b:b.caller", "session:b:b.holder",
    "reply:a:Fixture held:text",
    "call:b:b.caller:interlink:task:inbound",
    "settle:a:a.holder",
    // K a9522254f9: A looks b.holder up while B is up, on the same A boot that writes the owed task.
    'call:a:a.caller:session_status:{"mode":"session","service":{"fact":"b.service"},"sessionIDs":[{"session":"b.holder"}]}:b.holder.known',
    "stop:b",
    "call:a:a.caller:interlink:task:owed",
    "stop:a", "read:a:a.copied", "copy:a:copy",
    "reply:a:was not delivered:text", "start:a", "clock:a.started",
    "reply:copy:was not delivered:text", "start:copy", "clock:copy.started",
    'until:copy:a.holder:copy.off.own:{}:{"links":"links-off"}',
    'until:copy:a.caller::{"mode":"peers"}:{"items":0}',
    "notices:copy:a.caller:owed:was not delivered:copy.expiry",
    "notices:copy:a.caller:owed:links to other services are off:copy.expiry.off",
    "stop:copy", "read:copy:copy.off",
    'until:a:a.caller::{"mode":"peers"}:{"items":0}',
    "notices:a:a.caller:owed:was not delivered:a.expiry",
    "notices:a:a.caller:owed:(last: :a.expiry.last",
    "notices:a:a.caller:owed:links to other services are off:a.expiry.off",
    "helper:copy:enroll:enrolment",
    "reply:copy:the task belongs to the home that accepted it:text",
    "start:copy",
    'until:copy:a.holder::{"mode":"peers"}:{"scopes":"ended","cause":"copy"}',
    "stop:copy", "read:copy:copy", "stop:a", "read:a:a",
  ],
  "K-FI-NH10 exposed": [
    "session:a:a.caller", "session:b:b.h",
    "reply:b:Fixture NH10 start:text",
    "call:a:a.caller:interlink:task:start:r",
    "arm:a:k.claim.after-commit/kill/once",
    "reply:a:Fixture begin u:tool:u",
    "prompt:a:a.caller:Fixture begin u",
    "killed:a:k.claim.after-commit",
    "copy:a:copy", "start:copy", "session:copy:copy.view",
    'until:copy:copy.view:copy.off.own:{}:{"links":"links-off"}',
    'until:copy:copy.view::{"mode":"peers"}:{"items":0}',
    "notices:copy:a.caller::delivery unknown:unknown",
    "notices:copy:a.caller::reserved it and had not finished:reserved",
    "notices:copy:a.caller::was not delivered:not",
    "stop:copy", "read:copy:copy.off",
    "helper:copy:enroll:enrolment", "start:copy",
    'until:copy:copy.view::{"mode":"peers"}:{"scopes":"ended","cause":"copy"}',
    "notices:copy:a.caller::This home is a copy of another:copied",
    "stop:copy", "read:copy:copy", "stop:b", "read:b:b",
  ],
}
/** The copy plans' behaviour digests (`downgradeBehaviour`) at K's `7bf700a0ed`: any changed operand is refused. */
const copyDigests: Partial<Record<Plan["case"], string>> = {
  "K-FI-END-COPY-OWNER": "4e6ca7e309f1c186baa5a3e5d28500e3798f46607a2d72c2a9072fb4a5a9d1e5",
  "K-FI-NH10": "bcfc8823ba254031a5094bb53d8cd11b69a648b0c7d1431a2e196aae89f4b41e",
  "K-FI-NH10 exposed": "ec15433f89b342f5b97cb6a7a856b406838972ccd4c6aa974bc0bc1e7baceb9f",
}

/** K's copy plans: the exact operands and step sequence this adapter was wired to; a changed plan is refused, not adapted. */
export function validateCopy(plan: Plan) {
  if (!copyCase(plan.case) || downgradeBehaviour(plan) !== copyDigests[plan.case])
    throw new Error(`K's copy plan ${plan.case} differs in a behaviour-bearing operand from the plan this adapter was wired to`)
  if (downgradeSteps(plan).join("\n") !== copyPlans[plan.case]!.join("\n"))
    throw new Error(`K's copy plan ${plan.case} differs from the step sequence this adapter was wired to`)
}

/**
 * K's slice-8 H gates (CP-ocp-113 §9), wired at product `bef854d101` with K's `1d0c78f0c6`: S83, NH12 (c) and its
 * control, NH12 (f), and NH7/BARRIER/H2a's commit and interrupt sides. Their verdicts read stopped rows only.
 */
export function slice8Case(name: Plan["case"]) {
  return name === "K-FI-S83" || name === "K-FI-NH12 (c)" || name === "K-FI-NH12 (c) control" || name === "K-FI-NH12 (f)" ||
    name === "K-FI-NH7 / BARRIER / H2a: commit" || name === "K-FI-NH7 / BARRIER / H2a: interrupt"
}

/** A slice-8 plan's every step with the operands this adapter acts on, boot settings and helper modes included. */
export function slice8Steps(plan: Plan) {
  const base = downgradeSteps(plan)
  return plan.steps.map((step, index) => {
    switch (step.step) {
      case "start": {
        const { listenerOff, settings, ...rest } = step.boot ?? {}
        if (Object.keys(rest).length || step.as !== undefined) return `start:${step.home}:unexpected`
        return `start:${step.home}${listenerOff ? ":listener-off" : ""}${settings ? `:${canonicalText(settings)}` : ""}`
      }
      case "helper":
        return `helper:${step.home}:${step.action}:${step.as}${step.background ? ":background" : ""}` +
          `${step.when ? `:when:${step.when.fact}=${step.when.is}` : ""}`
      case "helper-done": return `helper-done:${step.home}:${step.as}`
      case "fact": return `fact:${step.name}`
      default: return base[index]!
    }
  })
}

const peersOn = (home: string, session: string, as: string, until: string) =>
  `until:${home}:${session}:${as}:{"mode":"peers"}:${until}`
const own = (home: string, session: string, as: string, links: string) => `until:${home}:${session}:${as}:{}:{"links":"${links}"}`
const taskUntil = (home: string, session: string, item: string, until: string) =>
  `until:${home}:${session}::{"mode":"task","task":{"item":"${item}"}}:${until}`
const nh12Check = 'start:a:listener-off:{"peer":{"openCheckMs":5000,"sampleAgeMs":5000}}'
const nh12Prefix = [
  "session:a:a.holder", "session:b:b.caller", "reply:a:Fixture inbound:text", "call:b:b.caller:interlink:task:inbound",
  "settle:a:a.holder", "stop:a", nh12Check, own("a", "a.holder", "off.own", "links-off"),
]
const slice8Plans: Partial<Record<Plan["case"], readonly string[]>> = {
  "K-FI-S83": [
    "session:a:a.caller", "session:b:b.holder", "reply:b:Fixture leave:text", "call:a:a.caller:interlink:task:t",
    "settle:b:b.holder", taskUntil("a", "a.caller", "t", '{"delivery":"accepted"}'), "stop:a", "stop:b",
    "helper:a:retire:retirement", "read:b:b.before", "reply:a:is closed here:text", "start:a",
    peersOn("a", "a.caller", "a.peers", '{"completion":"done"}'), "stop:a", "read:a:a", "reply:b:was cancelled:text",
    "start:b", peersOn("b", "b.holder", "", '{"scopes":"ended"}'), "stop:b", "read:b:b",
  ],
  "K-FI-NH12 (c)": [
    ...nh12Prefix, "stop:b", "helper:b:retire:retirement", "reply:a:was cancelled:text",
    peersOn("a", "a.holder", "a.peers", '{"scopes":"ended"}'), "stop:a", "read:a:a",
  ],
  "K-FI-NH12 (c) control": [...nh12Prefix, "elapse:30000", "stop:a", "read:a:a"],
  "K-FI-NH12 (f)": [
    "session:a:a.h1", "session:a:a.h2", "session:b:b.caller", "reply:a:Fixture first:text", "reply:a:Fixture second:text",
    "call:b:b.caller:interlink:task:t1", "call:b:b.caller:interlink:task:t2", "settle:a:a.h1", "settle:a:a.h2", "stop:a",
    "start:a:listener-off", own("a", "a.h1", "off.own", "links-off"), "call:b:b.caller:interlink:task:t3",
    "call:a:a.h1:interlink:return:r1", "reply:a:Fixture busy:text:hold", "prompt:a:a.h2:Fixture busy", "stop-session:a:a.h2",
    "stop:a", "read:a:a.off", "reply:b:Fixture back:text", "reply:b:was stopped:text", "reply:a:Fixture late:text",
    "start:a", own("a", "a.h1", "", "on"), taskUntil("b", "b.caller", "t1", '{"task":"returned"}'),
    taskUntil("b", "b.caller", "t2", '{"task":"stopped"}'), taskUntil("b", "b.caller", "t3", '{"delivery":"accepted"}'),
    "settle:a:a.h1", "stop:a", "read:a:a", "stop:b", "read:b:b",
  ],
  "K-FI-NH7 / BARRIER / H2a: commit": [
    "session:a:a.holder", "session:b:b.caller", "reply:a:Fixture barrier:text", "reply:a:was cancelled:text",
    "arm:a:k.tx.before-commit/hold/once", "arm:a:il.admit.after-enqueue/hold/once", "call:b:b.caller:interlink:task:t",
    "reached:a:k.tx.before-commit", "stop:b", "helper:b:retire:helper", "release:a:k.tx.before-commit",
    "reached:a:il.admit.after-enqueue", "helper:b:retire:helper.retried", "release:a:il.admit.after-enqueue",
    peersOn("a", "a.holder", "a.peers", '{"scopes":"ended"}'), "stop:a", "read:a:a",
  ],
  "K-FI-NH7 / BARRIER / H2a: interrupt": [
    "session:a:a.holder", "session:b:b.caller", "reply:a:Fixture warm:text", "call:b:b.caller:interlink:task:warm",
    "settle:a:a.holder", "reply:a:was cancelled:text", "arm:a:k.tx.before-commit/interrupt/once",
    "call:b:b.caller:interlink:task:t", "reached:a:k.tx.before-commit", "stop:b", "helper:b:retire:helper",
    peersOn("a", "a.holder", "a.peers", '{"scopes":"ended"}'), "stop:a", "read:a:a",
  ],
}
/** The slice-8 plans' behaviour digests (`downgradeBehaviour`) at K's `1d0c78f0c6`: any changed operand is refused. */
const slice8Digests: Partial<Record<Plan["case"], string>> = {
  "K-FI-S83": "b40abf84fe3d59a492db078c3d62ba293462c138b5121d9b9c9eca77de205e3e",
  "K-FI-NH12 (c)": "c8c7412112bf03651e9b47370540979e77ce20115db0606a74ee67a8c09d1df8",
  "K-FI-NH12 (c) control": "ee38609a0f31d0e58347a71c8a5e23f84bfc77b6274417239bec03741f467cdd",
  "K-FI-NH12 (f)": "d1d1a1273e906a8f91990e6143aa759192d04cf52b3dd1fd8d06191cc8c838d4",
  "K-FI-NH7 / BARRIER / H2a: commit": "130863f42a7f8208dfcae1c2551147a22341eb6ce7a97655405427f4eae9eee1",
  "K-FI-NH7 / BARRIER / H2a: interrupt": "f79fca742b20331b3b558b4ccffd3897d73956dbb319c64d5de0283120a1dabf",
}

/** K's slice-8 plans: the exact operands and step sequence this adapter was wired to; a changed plan is refused. */
export function validateSlice8(plan: Plan) {
  if (!slice8Case(plan.case) || downgradeBehaviour(plan) !== slice8Digests[plan.case])
    throw new Error(`K's slice-8 plan ${plan.case} differs in a behaviour-bearing operand from the plan this adapter was wired to`)
  if (slice8Steps(plan).join("\n") !== slice8Plans[plan.case]?.join("\n"))
    throw new Error(`K's slice-8 plan ${plan.case} differs from the step sequence this adapter was wired to`)
}

/**
 * K-FI-H2c's bounded added row (CP-ocp-113 §15.1), one phase as this adapter was wired to it at K's `3476394fc7`
 * (`peer/h/plans.ts` `peerSide`): A's peer task to B's `h`, held at its first claim's commit; in the held phase the
 * guard taken there and released after the later message's refusal and the window's rest; B's native exchange inside
 * its own clocks; the task's record; links on before and after.
 */
const h2cPhaseSteps = (phase: "free" | "held") => {
  const held = phase === "held"
  return [
    `session:a:a.${phase}.c`, `session:a:a.${phase}.d`, `session:b:b.${phase}.h`,
    `reply:b:Fixture H2c ${phase} peer task:tool:${phase}.peer.return`, `reply:a:Fixture H2c ${phase} peer back:text`,
    `reply:b:Fixture H2c ${phase} late note:text`,
    own("a", `a.${phase}.c`, `${phase}.a.linked`, "on"), own("b", `b.${phase}.h`, `${phase}.b.linked`, "on"),
    `clock:${phase}.begin`, "arm:a:k.claim.after-commit/hold/once",
    `reply:a:Fixture begin H2c ${phase}:tool:${phase}.peer`, `prompt:a:a.${phase}.c:Fixture begin H2c ${phase}`,
    "reached:a:k.claim.after-commit", ...(held ? ["store-hold:guard"] : []), `clock:${phase}.window`,
    "release:a:k.claim.after-commit",
    `session:b:b.${phase}.x`, `session:b:b.${phase}.y`, `reply:b:Fixture H2c ${phase} task:tool:${phase}.return`,
    `reply:b:Fixture H2c ${phase} back:text`, `reply:b:Fixture H2c ${phase} note:text`,
    `clock:${phase}.start`, `call:b:b.${phase}.x:interlink:task:${phase}.task`, `settle:b:b.${phase}.y`,
    `settle:b:b.${phase}.x`, `call:b:b.${phase}.x:interlink:message:${phase}.message`, `settle:b:b.${phase}.y`,
    `clock:${phase}.end`, `call:a:a.${phase}.d:interlink:message:${phase}.late`,
    ...(held ? ["elapse:1500", "store-release:guard", "call:a:a.held.d:interlink:message:held.late.again"] : []),
    taskUntil("a", `a.${phase}.c`, `${phase}.peer`, '{"task":"returned"}'), `settle:b:b.${phase}.h`, `settle:a:a.${phase}.c`,
    own("a", `a.${phase}.c`, `${phase}.a.after`, "on"), own("b", `b.${phase}.h`, `${phase}.b.after`, "on"),
    `clock:${phase}.done`,
  ]
}
const h2cSteps = [...h2cPhaseSteps("free"), ...h2cPhaseSteps("held"), "stop:a", "read:a:a", "stop:b", "read:b:b"]
/** K-FI-H2c's behaviour digest (`downgradeBehaviour`) at K's `3476394fc7`; `820584d6a4` changed only its verdict. */
const h2cDigest = "1aac564e17af9e88a3e47e2ce63620c3d1c4971c081af0a4ba319cb3c21d3223"

/**
 * K-FI-H2c's plan, refused unless it is the shape this adapter was wired to. The named checks state what the driver
 * relies on; the projected sequence and the behaviour digest then refuse any other change (a changed plan is refused,
 * not adapted). Empty is the wired plan.
 */
export function h2cProblems(plan: Plan) {
  const steps = downgradeSteps(plan)
  const at = (step: string) => steps.indexOf(step)
  const once = (step: string) => steps.filter((value) => value === step).length === 1
  const problems: string[] = []
  if (!linkedPair(plan)) problems.push("both homes linked from setup")
  const phases = { free: { begin: -1, done: -1 }, held: { begin: -1, done: -1 } }
  for (const phase of ["free", "held"] as const) {
    const clocks = ["begin", "window", "start", "end", "done"].map((name) => `clock:${phase}.${name}`)
    const marks = clocks.map(at)
    if (!clocks.every(once) || marks.some((mark, index) => index > 0 && mark <= marks[index - 1]!))
      problems.push(`${phase}: its clocks begin, window, start, end and done, once each and in that order`)
    const [begin, window, start, end, done] = marks as [number, number, number, number, number]
    phases[phase] = { begin, done }
    const inPhase = (step: string) => steps.flatMap((value, index) => value === step && index > begin && index < done ? [index] : [])
    const [arm] = inPhase("arm:a:k.claim.after-commit/hold/once")
    const [prompt] = inPhase(`prompt:a:a.${phase}.c:Fixture begin H2c ${phase}`)
    const [reached] = inPhase("reached:a:k.claim.after-commit")
    const [release] = inPhase("release:a:k.claim.after-commit")
    if (arm === undefined || prompt === undefined || reached === undefined || release === undefined ||
        !(begin < arm && arm < prompt && prompt < reached && reached < window && window < release && release < start))
      problems.push(`${phase}: A's first claim armed after begin, its task prompted, the claim reached before the window clock and released before the exchange`)
    const [late] = inPhase(`call:a:a.${phase}.d:interlink:message:${phase}.late`)
    const [record] = inPhase(taskUntil("a", `a.${phase}.c`, `${phase}.peer`, '{"task":"returned"}'))
    if (late === undefined || record === undefined || !(end < late && late < record))
      problems.push(`${phase}: the later message sent after the exchange and before the task's record`)
    if (h2cExchange(plan, phase) !== `call:b:b.${phase}.x:interlink:task:${phase}.task,settle:b:b.${phase}.y,settle:b:b.${phase}.x,` +
        `call:b:b.${phase}.x:interlink:message:${phase}.message,settle:b:b.${phase}.y`)
      problems.push(`${phase}: B's task, message and their settles inside its exchange clocks`)
  }
  const holds = steps.flatMap((step, index) => step === "store-hold:guard" ? [index] : [])
  const releases = steps.flatMap((step, index) => step === "store-release:guard" ? [index] : [])
  const free = phases.free
  if (steps.some((step, index) => index > free.begin && index < free.done &&
      (step.startsWith("store-hold:") || step.startsWith("store-release:") || step.startsWith("elapse:"))))
    problems.push("free: no guard and no rest")
  const held = phases.held
  const reached = steps.findIndex((step, index) => index > held.begin && step === "reached:a:k.claim.after-commit")
  if (holds.length !== 1 || !(reached >= 0 && reached < holds[0]! && holds[0]! < at("clock:held.window")))
    problems.push("held: the guard taken once, after A's first claim was reached and before the window clock")
  const rest = steps.findIndex((step, index) => index > at("call:a:a.held.d:interlink:message:held.late") && step === "elapse:1500")
  const again = at("call:a:a.held.d:interlink:message:held.late.again")
  if (releases.length !== 1 || !(rest >= 0 && rest < releases[0]! && releases[0]! < again && again < held.done))
    problems.push("held: the guard released once, after the window's rest and before the later message is sent again")
  if (steps.join("\n") !== h2cSteps.join("\n")) problems.push("the step sequence this adapter was wired to")
  if (downgradeBehaviour(plan) !== h2cDigest) problems.push("every behaviour-bearing operand as wired (digest)")
  return problems
}

export function validateH2c(plan: Plan) {
  const problems = h2cProblems(plan)
  if (problems.length) throw new Error(`K-FI-H2c differs from the plan this adapter was wired to: ${problems.join("; ")}`)
}

/** K's check-1 fixture step names its stopped home by `of`, never `home`; only A's later profile end is commissioned. */
export function nFixtureOperand(step: Step) {
  if (step.step !== "n-fixture" || "home" in step || step.of !== "a" || step.name !== "later-profile-end")
    throw new Error("Only A's later profile end, named by `of`, is a commissioned N fixture")
  return "a" as const
}

/**
 * One monotonic budget for a whole plan step, from the moment it is taken: each later wait asks for what is left,
 * and a wait asked for after the budget is spent fails the step rather than starting a fresh allowance.
 */
export function stepBudget(within: number, now: () => number = () => performance.now()) {
  const started = now()
  return (what: string) => {
    const left = within - (now() - started)
    if (left <= 0) throw new Error(`K's ${within} ms window was spent by ${what}`)
    return left
  }
}

/**
 * A step's planned inputs, settled inside its one budget: each wait is given only what is left, a match that returns
 * after the budget is spent fails the step, and so does a recipient that goes idle only after it. Nothing here starts
 * a fresh allowance.
 */
export async function settleWithin<T>(items: readonly T[], left: (what: string) => number,
    wait: (item: T, within: number) => Promise<unknown>, after: () => Promise<void>) {
  for (const item of items) {
    await wait(item, left("a planned input"))
    left("a planned input's match")
  }
  await after()
  if (items.length) left("the planned inputs' recipients going idle")
}

/** N's stopped helper's exact refusal when the host registry's lock is held (`network/local.ts:30-33`). */
export const registryBusyText = "The host registry is busy; no new result was recorded"

/**
 * N's registry-busy refusal, exactly as the ordinary helper CLI reports it: the helper turns the store's busy error
 * into its operator message (`server/src/interlink-peer-helper.ts:36`), and the CLI prints that message alone on
 * stderr with exit 1 and nothing on stdout (`cli/script/interlink-peer.ts:135-140`). The home lease's own busy, a
 * cleanup note appended to the message, or any other output is not this refusal.
 */
export function registryBusyRefusal(result: { readonly code: number; readonly stdout: string; readonly stderr: string }) {
  return result.code === 1 && result.stdout === "" && result.stderr.replace(/\r?\n$/, "") === registryBusyText
}

/**
 * An enrolled boot started while the run holds the vault's registry guard (K-H-CHECK-1's control), read
 * from its carrier's cut stream up to a fence. At 9c6a47fff8 (CP-ocp-114 N1) the start checks its binding before its
 * lease under the guard (`network/store.ts:1003-1015`): each try cuts `binding-check` and, busy, returns before
 * `binding-checked`. After the 2 s setup wait the binding is unproved, so the start takes its free lease only to fence,
 * lets it go at once and runs links off with store-busy (`network/bootstrap.ts:123-128`, `server/src/interlink-peer.ts:93-98,113`):
 * a lock taken after the last check, and never `n.lease.acquired`, which the server cuts only after a kept lease (`:110`).
 * Before N1 the same boot kept its lease and met the guard at attach. Empty `problems` is this shape.
 */
export function unprovedBoot(events: readonly Record<string, unknown>[]) {
  const names = events.filter((event) => event.type === "cut").map((event) => event.name)
  const checks = names.filter((name) => name === "n.store.binding-check").length
  const last = names.lastIndexOf("n.store.binding-check")
  const probe = last < 0 ? -1 : names.indexOf("n.store.lock-acquired", last + 1)
  const problems = [
    ...(checks ? [] : ["no binding check was cut"]),
    ...(names.includes("n.store.binding-checked") ? ["a binding check completed, so the guard was not held across it"] : []),
    ...(names.includes("n.lease.acquired") ? ["the start kept its home lease"] : []),
    ...(checks && probe < 0 ? ["no lock was taken after the last binding check (the lease fence)"] : []),
  ]
  return { checks, problems }
}

/**
 * A plan that names a boot (`start`'s `as`): the timed-boot instrument it selected (the boot's ready time and the
 * child's lag window) was withdrawn with H2c's held boot at K's `3476394fc7`, so no plan may ask for it.
 */
export function namesBoot(plan: Plan) {
  return plan.steps.some((step) => step.step === "start" && step.as !== undefined)
}

/** Refuse an extended plan before allocating homes rather than partially acting on a later tranche. */
export function selectedPlan(suite: InitialSuite): Plan {
  const allowed = new Set<Step["step"]>([
    "start", "stop", "helper", "session", "reply", "unhold", "call", "settle", "until", "reached", "release", "read", "fact",
  ])
  if (suite === "h-retry" || suite === "h-retry-control") allowed.add("notice")
  if (suite === "h-retry") for (const step of ["store-hold", "store-release", "elapse"] as const) allowed.add(step)
  if (suite === "h-passive" || suite === "h-passive-control") for (const step of ["prompt", "notices"] as const) allowed.add(step)
  if (suite === "h-passive") for (const step of ["arm", "store-hold", "store-release", "notice"] as const) allowed.add(step)
  const plan = plans[initialCases[suite]]
  const crash = plannedCrash(plan.case)
  const wake = wakeBoot(plan.case)
  const waiting = waitingCase(plan.case)
  const s74 = suite === "h-s74"
  if (crash) for (const step of ["arm", "prompt", "killed"] as const) allowed.add(step)
  if (s74) for (const step of ["probe", "elapse", "clock"] as const) allowed.add(step)
  if (suite === "h-s75") for (const step of ["stop-session", "clock"] as const) allowed.add(step)
  const downgrade = downgradeFamily(plan.case)
  if (downgrade) {
    // The exact reviewed sequence (validateDowngrade) decides every operand; this only admits the step kinds.
    for (const step of ["elapse", "prompt", "revert", "stop-session"] as const) allowed.add(step)
    validateDowngrade(plan)
  } else if (plan.steps.some((step) => step.step === "start" && step.boot?.build !== undefined))
    throw new Error("Only K's downgrade plans boot the pre-K build")
  const copied = copyCase(plan.case)
  if (copied) {
    // The exact wired sequence (validateCopy) decides every operand; this only admits the step kinds.
    for (const step of ["copy", "clock", "notices", "prompt"] as const) allowed.add(step)
    validateCopy(plan)
  }
  const slice8 = slice8Case(plan.case)
  if (slice8) {
    // The exact wired sequence (validateSlice8) decides every operand; this only admits the step kinds.
    for (const step of ["elapse", "prompt", "stop-session", "arm"] as const) allowed.add(step)
    validateSlice8(plan)
  }
  if (isH2b(plan.case)) for (const step of ["elapse", "store-hold", "store-release", "probe"] as const) allowed.add(step)
  if (suite === "h-h2b-closed") allowed.add("seed")
  const loss = listenerLossSide(plan.case)
  if (loss) allowed.add("n-off")
  if (loss === "b" && !isR1m1(plan.case)) for (const step of ["arm", "prompt"] as const) allowed.add(step)
  if (isH2d(plan.case) || waiting) for (const step of ["mark", "clock", "count", "elapse"] as const) allowed.add(step)
  if (suite === "h-h2d-held" || waiting === "restored") allowed.add("conflict")
  if (suite === "h-end-restart-grace") for (const step of ["clock", "elapse"] as const) allowed.add(step)
  if (suite === "h-h2c") {
    // The exact wired sequence (validateH2c) decides every operand; this only admits the step kinds.
    for (const step of ["clock", "store-hold", "store-release", "arm", "prompt", "elapse"] as const) allowed.add(step)
    validateH2c(plan)
  }
  if (namesBoot(plan)) throw new Error("No commissioned plan names a boot")
  if (isCheck1(plan.case)) {
    allowed.add("n-fixture")
    const control = suite === "h-check-1-control"
    if (control) for (const step of ["store-hold", "store-release", "elapse"] as const) allowed.add(step)
    validateCheck1(plan, control)
  }
  const check2 = suite === "h-check-2"
  if (check2) {
    for (const step of ["elapse", "count"] as const) allowed.add(step)
    validateCheck2(plan)
  } else if (plan.steps.some((step) => step.step === "start" && step.boot?.cuts?.some((rule) => rule.cut === "n.lease.acquired")))
    throw new Error("Only CHECK-2 holds N's home lease")
  if (isR1m1(plan.case)) {
    for (const step of ["endpoint", "elapse", "notices"] as const) allowed.add(step)
    if (suite === "h-r1m1-restart") allowed.add("notice")
    const endpoints = plan.steps.filter((step) => step.step === "endpoint")
    if (endpoints.length !== 2 || endpoints[0]?.home !== "b" || endpoints[1]?.home !== "b" ||
      endpoints[0].as !== "b.endpoint.before" || endpoints[1].as !== "b.endpoint.after")
      throw new Error("Expected the two ordered B issued-listener witnesses")
  }
  if (!plan.setup.a || !plan.setup.b || plan.setup.copy || plan.judgedOn)
    throw new Error("Expected the separately executed two-home plan")
  const losses = plan.steps.filter((step) => step.step === "n-off")
  if (loss && (losses.length !== 1 || losses[0]?.home !== loss || losses[0].as !== `${loss}.off`))
    throw new Error("Expected one loss of the commissioned home's issued listener")
  const facts: ReturnType<typeof failureFact>[] = []
  let arms = 0
  let kills = 0
  for (const step of plan.steps) {
    if (!allowed.has(step.step)) throw new Error(`Step ${step.step} is outside this tranche proof`)
    if ("home" in step && selectedSide(step.home) === "copy" && !copyCase(plan.case))
      throw new Error("Only K's copy plans name a copy home")
    if (step.step === "helper" && copied) {
      if (step.action !== "enroll" || step.home !== "copy" || step.as !== "enrolment" || step.background || step.when)
        throw new Error("A copy plan commissions only the copy's own synchronous enrolment")
    } else if (step.step === "helper" && slice8) {
      // validateSlice8 fixed each helper's home, action, mode and condition.
    } else if (step.step === "helper") {
      const side = receiverCrashCut(plan.case) || waiting ? "a" : "b"
      if (step.action !== "retire" || step.background || step.when || step.home !== side || suite === "h-s72-control" || wake || suite === "h-s75" || s74 || waiting === "restored")
        throw new Error("Only the assigned synchronous stopped fixture retirement is commissioned")
    }
    if (step.step === "fact") facts.push(failureFact(step.name))
    if ((step.step === "store-hold" || step.step === "store-release") && step.as !== "guard")
      throw new Error("No commissioned guard with that name")
    if (step.step === "arm" && !slice8) {
      const claim = (suite === "h-passive" || suite === "h-h2c") && step.home === "a" && step.cut.cut === "k.claim.after-commit"
      const decision = loss === "b" && step.home === "b" && step.cut.cut === "k.decision.before-gate"
      const reserved = crash && step.home === crash.home && step.cut.cut === crash.cut &&
        step.cut.action === (crash.cut === "k.tx.before-commit" && arms === 0 ? "hold" : "kill")
      const permitted = ((claim || decision) && step.cut.action === "hold") || reserved
      if (!permitted || step.cut.fire !== "once")
        throw new Error("Expected only a named once cut on its commissioned fixture")
      arms++
    }
    if (step.step === "killed") {
      if (step.home !== crash?.home || step.cut !== crash.cut || ++kills !== 1) throw new Error("Unexpected planned kill step")
    }
    if (step.step === "stop-session" && !slice8 && (step.home !== "b" || step.session !== "b.h"))
      throw new Error("Only S75's held fixture session can receive the native Stop")
    if (step.step === "stop" && step.whileHeld && (suite !== "h-rk2c-shutdown" || step.home !== "a"))
      throw new Error("Only RK2c's named graceful shutdown may stop with an unreleased hold")
    if (step.step === "probe") {
      const reserved = isH2b(plan.case) && step.home === "b" && step.item === "s" && step.prompt === undefined && step.as === "s.held"
      const slow = s74 && step.home === "a" && (s74LocalProbes.includes(step.as)
        ? step.prompt === "Fixture S74 local" && step.item === undefined
        : s74PeerProbes.includes(step.as) && step.item === "peer" && step.prompt === undefined)
      if (!reserved && !slow) throw new Error("Only the exact stopped reservations may supply a native probe")
    }
    if (step.step === "seed" && (step.home !== "b" || step.item !== "s" || step.seed !== "close-reserved-start"))
      throw new Error("Only K's named stopped H2b seed is commissioned")
    if (copied && (step.step === "notice" || step.step === "notices")) {
      // validateCopy fixed every copy-plan count's home, session, item and text.
      if (step.step !== "notices" || step.session !== "a.caller") throw new Error("No exact native notice count for this copy plan")
    } else if (step.step === "notice" || step.step === "notices") {
      const item = step.item === "note" || step.item === "queued"
      const r1 = isR1m1(plan.case) && (suite === "h-r1m1-restart"
        ? step.item === "t" && step.contains === "but its return was not delivered" &&
          step.as === (step.step === "notice" ? "told" : "told.count")
        : step.step === "notices" && step.item === undefined && step.contains === "Reconciled with" && step.as === "rounds")
      if (step.home !== "a" || step.session !== "a.caller" || !(isR1m1(plan.case) ? r1 : item))
        throw new Error("No exact native notice proof for this plan operand")
    }
    if (step.step === "count" && !check2) {
      const planned = step.since && windowPlan(plan.case, step.since)
      if (!planned || step.home !== planned.side || !Object.hasOwn(planned.counts, step.as) || planned.counts[step.as] !== step.cut)
        throw new Error("Expected the exact named cut, mark and fixture side")
    }
    if (step.step === "conflict") {
      const top = step.action === "equivocate" && step.as === "held"
      if (!(suite === "h-h2d-held" && step.home === "b" && top) &&
          !(waiting === "restored" && step.home === "a" && (top || (step.action === "resolve" && step.as === "valid"))))
        throw new Error("The nominated stopped fixture publisher and exact address action must both match")
    }
  }
  if (crash && (kills !== 1 || arms !== (crash.cut === "k.tx.before-commit" ? 2 : 1)))
    throw new Error("A fixture crash must name its one ordered cut sequence")
  if (s74) {
    const boots = plan.steps.filter((step) => step.step === "start")
    const first = boots[0]?.boot?.cuts?.[0]
    const second = boots[1]?.boot?.cuts?.[0]
    const windows = plan.steps.filter((step) => step.step === "elapse").map((step) => step.ms)
    // The peer start's own reserved-then-killed sequence holds a different cut, which the crash check above validates.
    const holds = plan.steps.flatMap((step) => (step.step === "reached" || step.step === "release") && step.cut === "k.branch.after-prepass"
      ? [`${step.step}:${step.home}:${step.cut}`] : [])
    const probes = plan.steps.flatMap((step) => step.step === "probe" ? [step.as] : [])
    if (boots.length !== 2 || boots.some((step) => step.home !== "a" || step.boot?.slowPromptMs !== s74PromptDelay) ||
        boots[0]?.boot?.cuts?.length !== 1 || first?.cut !== "k.branch.after-prepass" || first.action !== "fail" || first.fire !== "every" ||
        boots[0]?.boot?.settings !== undefined ||
        boots[1]?.boot?.cuts?.length !== 1 || second?.cut !== "k.branch.after-prepass" || second.action !== "hold" || second.fire !== "once" ||
        boots[1]?.boot?.settings?.bootStageMs !== 1_000 || windows.join() !== [3_000, 3_000, 2_000, s74PromptDelay + 5_000].join() ||
        holds.join() !== ["reached:a:k.branch.after-prepass", "release:a:k.branch.after-prepass"].join() ||
        probes.join() !== ["local.held", "peer.held", "peer.linked", "local.linked", "local.after", "peer.after"].join())
      throw new Error("S74 requires the two exact slow first-prompt boots, the second's one branch hold, and their separate windows")
  }
  if (wake || suite === "h-s75") {
    const boot = plan.steps.flatMap((step) => step.step === "start" ? [step] : [])
    const expected: Cut = wake ?? { cut: "k.resume.before-gate", action: "hold", fire: "once" }
    const rules = boot[0]?.boot?.cuts
    const rule = rules?.[0]
    if (boot.length !== 1 || boot[0]?.home !== crash?.home || rules?.length !== 1 || rule?.cut !== expected.cut ||
        rule.action !== expected.action || rule.fire !== expected.fire)
      throw new Error("Expected the exact post-crash boot rule on the killed fixture")
  }
  validateWindows(plan)
  if (isH2b(plan.case)) {
    const bBoot = plan.steps.flatMap((step) => step.step === "start" && step.home === "b" ? [step] : [])
    const cuts = bBoot[0]?.boot?.cuts
    const rule = cuts?.[0]
    if (bBoot.length !== 1 || cuts?.length !== 1 || rule?.cut !== "k.branch.after-storage" || rule.action !== "hold" || rule.fire !== "once")
      throw new Error("The H2b guard is acquired after the one post-attach storage hold")
  }
  const bootCuts = plan.steps.flatMap((step) => step.step === "start" && step.home === "a" ? step.boot?.cuts ?? [] : [])
  const rule = bootCuts[0]
  const hold = suite === "h-nh1-held" ? "k.branch.after-storage" : suite === "h-nh11-h" ? "k.open.before-cut" : undefined
  if (hold && !(bootCuts.length === 1 && rule?.cut === hold && rule.action === "hold" && rule.fire === "once"))
    throw new Error("Expected K's held plan at the commissioned boot cut")
  if (suite === "h-nh1-failed" || suite === "h-nh1-recovered") {
    const fact = facts[0]
    if (facts.length !== 1 || fact?.case !== plan.case || bootCuts.length !== 1 || rule?.cut !== fact.cut || rule.action !== "fail" || rule.fire !== "every")
      throw new Error("Expected K's exact failure fact and matching every-hit cut on A")
  } else if (facts.length) throw new Error("This plan does not request failure-count facts")
  return plan
}

export function foundSession(sessions: ReadonlyMap<string, FixtureSession>, name: string, side?: Side) {
  const session = sessions.get(name)
  if (!session || (side !== undefined && side !== session.side))
    throw new Error(`Missing planned session ${name} on its assigned home`)
  return session
}

export function outcomeItem(metadata: Observation["metadata"], name: string) {
  const id = metadata[name]?.id
  if (typeof id !== "string" || !/^msg_[A-Za-z0-9_-]+$/.test(id))
    throw new Error(`No actual native tool-success item ID for ${name}`)
  return id
}

function scalar(
  arg: Arg,
  observation: Pick<Observation, "facts" | "metadata">,
  sessions: ReadonlyMap<string, FixtureSession>,
): ResolvedArg {
  if (typeof arg !== "object") return arg
  if ("session" in arg) return foundSession(sessions, arg.session).id
  if ("item" in arg) return outcomeItem(observation.metadata, arg.item)
  const fact = Object.hasOwn(observation.facts, arg.fact) ? observation.facts[arg.fact] : undefined
  if (fact === null || fact === undefined) throw new Error(`No recorded fixture fact ${arg.fact}`)
  return fact
}

export function resolvePlanArgs(
  args: Args,
  observation: Pick<Observation, "facts" | "metadata">,
  sessions: ReadonlyMap<string, FixtureSession>,
) {
  return Object.fromEntries(
    Object.entries(args).map(([name, value]) => [
      name,
      Array.isArray(value)
        ? (value as readonly Arg[]).map((item) => scalar(item, observation, sessions))
        : scalar(value as Arg, observation, sessions),
    ]),
  ) as Record<string, ResolvedArg | readonly ResolvedArg[]>
}
