// CP-ocp-115: execute commissioned K plans through the same owned homes and native model loop.
import path from "node:path"
import { fixtureClock, type ClockStamp, type CutEvent } from "../../../../../cli/script/interlink-homes-controls"
import { s74PromptDelay, type FirstTaskPromptEvent } from "../../../../../cli/script/interlink-homes-first-prompt"
import { InterlinkNetworkText } from "../../../../src/acf/interlink/network/text"
import { InterlinkText } from "../../../../src/acf/interlink/text"
import { offline, type KRows, type NativeInput } from "../peer/h/read"
import { COPY_CLOSED, H2D_CLOCK_STEP_TOLERANCE_MS, plans, type Boot, type Cut, type Plan, type Step } from "../peer/h/plans"
import { calibrateIdentity, fileIdentity, type Identity, sameFile } from "./collector-corpus"
import { seeds } from "../peer/h/seeds"
import { downgradeAllowed, links, meets, RETRY_SLACK_MS, verdicts, type Observation } from "../peer/h/verdicts"
import { peerDefaults } from "../../../../src/acf/interlink/contract"
import {
  armTool, type Attested, attestedRecord, canonicalJSON, countedNotices, firstTurn, fixtureProjectID, idle, kRowsOf, liveNoticeFacts, nativeNotice,
  nativeNoticeCandidates, nativeNoticeReceipt,
  fixtureRows, nativePeerInput, nativePeerRecipient, nativeStoredNotices, outboxDelivery, peerInputReceipt, peerNoticeLanded, probeReservedSession, prompt, requireFact, revertSession, seen, session, settleTool,
  peerStartCreated, type Source, startedInHomeProject, startedInProject, stopFixtureTurn, type StoppedHome, stoppedAttestation, stoppedRestartReceipt, userMessageByText, waitForFirstNoSend,
} from "./assert"
import { type ClockBeacon, controlled, countedCuts, enrolledReference, holdRegistry, holdRegistryStopped, laterProfileEnd,
  liveIncarnation, peerHelper, signedFixtureAddress, windowCuts } from "./control"
import { copyEnvironment, ForcedFixtureStop, type Home, type Homes, type Owned, until } from "./home"
import { object, writeNew } from "./manifest"
import { type CancelText, type ExactPeerInput, isPassiveText, isReconcileNotice, passiveDigest, matchesFixtureInput, matchesHistoryInput, matchesNotice, matchesReconcileReturn,
  type Intent, type PassiveInput, type Side, type Tool, type scriptedModel } from "./model"
import { cancelContinuation, cancelRetryWindow, cancelTexts, settleCancelOutcome } from "./cancel"
import { copyBesideCause } from "./n-operands"
import { CaseInconclusive, digest } from "./report"
import { s74Timing } from "./s74-timing"
import {
  ClockWatch, type Clocks, type derivedFact, judgeOrder, pairGuard, STOPPED_TIME_TOLERANCE_MS, storedIDs, type StoredIDs, storedTimes,
  timedOutcome, type TimedFact, watchOver, watchSummary,
} from "./stopped-times"
import { copyCase, deliveredNoticeLayout, downgradeFamily, failureFact, firstAttemptRefusal, foundSession, h2cAddedRow, h2cClockProblem, h2cCue,
  type H2cCue, type H2cFirstReading, type H2cPhaseInput,
  stepBudget, isCheck1, isH2b, isH2d, isR1m1, listenerLossSide, nFixtureOperand, outcomeItem, plannedCrash,
  preKPermit, receiverCrashCut, resolvePlanArgs,
  registryBusyRefusal, registryBusyText, s74LocalProbes, s74PeerProbes, selectedSide, settleWithin, slice8Case, steppedExchange, stoppedReservation, unprovedBoot,
  waitingCase, wakeBoot, windowMarks, windowPlan } from "./tranche-operands"

type Model = ReturnType<typeof scriptedModel>
type Carrier = ReturnType<typeof controlled>
type ToolResult = Awaited<ReturnType<typeof settleTool>>
type Installed = Awaited<ReturnType<typeof enrolledReference>>
/** The two enrolled homes every plan starts from; K's copy plans add a third, `copy`, made by their `copy` step. */
type Pair = Exclude<Side, "copy">
const exactCohort = new Set<Plan["case"]>(["K-H-RETRY", "K-H-RETRY control", "K-H-PASSIVE", "K-H-PASSIVE control"])
const knownEnd = "K-FI-END-RESTART-GRACE"
const r1m1Restart = "K-FI-R1M1 restart"
const s72Control = "K-FI-S72 control"
const s74 = "K-FI-S74"
const s75 = "K-FI-S75"
const h2cCase = "K-FI-H2c"
const check2Case = "K-H-CHECK-2"
const r1h2Hazard = "K-FI-R1H2 hazard"
const ctl6 = "K-CTL-6"
/** K's downgrade plans: B's own local prompts (exact plain cues); every other B input there is A's peer task or start. */
const downgradeLocalPrompts = new Set(["Fixture NH4 first", "Fixture CTL6 busy"])
/** K's slice-8 cases this adapter routes by name (the rest of the family is `slice8Case`). */
const s83 = "K-FI-S83"
const nh12c = "K-FI-NH12 (c)"
const nh12f = "K-FI-NH12 (f)"
const barrierCommitCase = "K-FI-NH7 / BARRIER / H2a: commit"
const barrierInterruptCase = "K-FI-NH7 / BARRIER / H2a: interrupt"

/**
 * NH12 (f): the two inputs that wake B's caller at A's relink: A's return for t1, and t2's close, which is either A's
 * report ("was stopped on") or a reconcile round's notice ("was stopped there"), whichever lands first; the other is
 * passive and wakes nothing (K's plan, `1d0c78f0c6`; its verdict reads which from B's stopped native records). Native
 * may promote both wakes into one turn, so they are armed as one plain pair (`model.ts`).
 */
const nh12fPair = ["Fixture back", "was stopped"] as const
/**
 * NH10 exposed's expiry wait (about 270 polls, 550 model requests at 758c): pauses grow from 80 ms to a second, and the
 * last five seconds of K's window are polled at the steady 80 ms (review 2026-11-23T01-02, findings 1 and 2).
 */
const STATUS_POLL_BACKOFF = { maxMs: 1_000, tailMs: 5_000 } as const
const strictCue = (name: Plan["case"]) => exactCohort.has(name) || listenerLossSide(name) !== undefined || isH2d(name) ||
  isR1m1(name) || waitingCase(name) !== undefined || plannedCrash(name) !== undefined || name === knownEnd || name === h2cCase ||
  name === check2Case || downgradeFamily(name) || copyCase(name)
const copyOwner = "K-FI-END-COPY-OWNER"
const nh10 = "K-FI-NH10"
const nh10Exposed = "K-FI-NH10 exposed"
/** K's NH10 expiry reply cue: each home's own expiry notice for the owed item, armed by the plan. */
const notDelivered = "was not delivered"
/**
 * N's links-off observation for a copy booting beside its source on the source's enrolment reference (`network/bootstrap.ts`
 * prepare). At 9c6a47fff8 (N1) the start's home is the reference's own, so the copy's database outside it is the detail.
 */
const copyMismatch = copyBesideCause
/**
 * One notice the copy plans expect a home to tell a session (an expiry, the copy rule's holder or caller notice):
 * armed before the boot that tells it, answered once, and settled before that session is polled or counted.
 * `options`: the designed alternatives' exact notices, by name; the observed one names the header item.
 */
type CopyNotice = {
  readonly side: Side
  readonly label: string
  readonly recipient: string
  readonly reply: string
  readonly options: readonly { readonly name: string; readonly task: string; readonly spans: readonly string[] }[]
  readonly pair?: string
}
type Session = { readonly side: Side; readonly id: string }
type Booted = { readonly child: Owned; readonly carrier: Carrier; readonly cuts: readonly Cut[] }
type QuietWindow = {
  readonly side: Side
  readonly boot: Booted
  readonly begin: ClockBeacon
  mark?: { readonly as: string; readonly clock: ClockStamp; readonly child: ClockBeacon }
  sleep?: { readonly requested: number; readonly before: ClockStamp; readonly firstWake: ClockStamp; readonly after: ClockStamp }
  finish?: { readonly end: ClockStamp; readonly child: ClockBeacon; readonly events: readonly CutEvent[] }
}

/** A boot's own origin: before its first IPC event and first cut, so `windowCuts` validates the whole stream to a beacon. */
const bootOrigin: ClockBeacon = { at: 0, mono: 0, cursor: -1, cutSequence: 0 }
const elapsed = (from: ClockStamp, to: ClockStamp) => ({ wall: to.at - from.at, mono: to.mono - from.mono })
type HelperRun = Awaited<ReturnType<typeof peerHelper>>

const stepped = (duration: ReturnType<typeof elapsed>) => Math.abs(duration.wall - duration.mono) > H2D_CLOCK_STEP_TOLERANCE_MS
type RetirementNotice = { side: Side; label: string; recipient: string; cue: Extract<Intent["cue"], { role: "notice" }>; reply: string }
type ReconcileProof = { label: string; spans: Extract<Intent["cue"], { role: "reconcile-return" }>["spans"]; reply: string }
type CancelProof = {
  readonly side: Side
  readonly caller: string
  readonly label: string
  readonly expected: CancelText
  readonly shape: "inline" | "pending"
  readonly result: ToolResult
}
type Response = {
  readonly side: Side
  readonly cue: string
  readonly label: string
  readonly text?: string
  readonly unhold?: () => void
  readonly call?: { readonly name: string; readonly tool: Tool }
  /** The exact model cue this responder was armed with (a started session's title reuses it). */
  readonly input?: Intent["cue"]
  recipient?: string
  consumed?: true
}

type StopOutcome = Awaited<ReturnType<typeof stopFixtureTurn>>
type TaskCloseProof = {
  readonly label: string
  readonly cue: Extract<Intent["cue"], { role: "fixture-input" }>
  readonly task: string
  readonly holder: string
  readonly caller: string
  readonly reply: string
  /** K-CTL-6 only: the reconcile-first alternative's exact cue (K 4.4: B's new contact reconciles T before the report). */
  readonly reconcile?: Extract<Intent["cue"], { role: "reconcile-return" }>
  /** B's report as recorded at A (its own ID), in either order. */
  item?: string
  /** K-CTL-6: which designed order woke A, from the scripted model's own match. */
  order?: "report-first" | "reconcile-first"
  /** The live notice receipt in full (ID, sequence, time, text and the reply's identity), re-run stopped. */
  receipt?: Awaited<ReturnType<typeof nativeNoticeReceipt>>
  /** Reconcile first: the passive report as it landed at A (K's row, read live as a labelled wait input). */
  report?: { readonly id: string; readonly admitted: string; readonly native: NativeInput }
}
type FirstPromptCandidate = { readonly name: "local" | "peer"; readonly recipient: string; readonly item: string;
  readonly cue: Extract<Intent["cue"], { role: "fixture-input" }>
}
const s74Bodies = { local: "Fixture S74 local", peer: "Fixture S74 peer" } as const
const s74Title = "Fixture S74 started"

export class TrancheDriver {
  readonly homes: Homes
  readonly model: Model
  readonly installed: Readonly<Record<Pair, Installed>>
  readonly caseID: Plan["case"]
  readonly sessions = new Map<string, Session>()
  readonly boots = new Map<Side, Booted>()
  readonly calls = new Map<string, { readonly side: Side; readonly result: ToolResult }>()
  readonly facts: Record<string, Observation["facts"][string]> = Object.create(null)
  readonly status: Record<string, string> = Object.create(null)
  readonly metadata: Record<string, Readonly<Record<string, unknown>>> = Object.create(null)
  readonly snapshots: Record<string, KRows> = Object.create(null)
  readonly #replies: Response[] = []
  readonly #held = new Map<Side, Awaited<ReturnType<Carrier["cut"]>>>()
  readonly #guards = new Map<string, Awaited<ReturnType<typeof holdRegistry>>>()
  /** Enrolled boots started under a held guard, numbered for their records. */
  #guardBoots = 0
  /** K-FI-H2c's held task, read live just before the guard's release (`h2cFirstAttempt`). */
  #h2cFirst: H2cFirstReading | undefined
  /** K-FI-H2c: each phase's fences on A's carrier stream (beacons at `begin` and `done`) and the claim cuts between them. */
  readonly #h2cFences = new Map<"free" | "held", { readonly begin: ClockBeacon; claims?: H2cPhaseInput["claims"] }>()
  /** K-FI-H2c's added row's record (`h2c-added-row.json`), also exported in the case evidence. */
  #h2cRecord: Record<string, unknown> | undefined
  /** A launched child not yet proved ready because its plan holds a pre-service cut (CHECK-2's lease). */
  readonly #unready = new Map<Side, Owned>()
  readonly #armCursors = new Map<string, number>()
  readonly #stopped = new Map<Side, Owned>()
  readonly #crashDatabase = new Map<Side, string>()
  readonly #seeded: string[] = []
  #quietWindow?: QuietWindow
  #markedWindows = 0
  #waitingConflict?: { publisher: Owned; receipt: Awaited<ReturnType<typeof signedFixtureAddress>> }
  #failureFact?: ReturnType<typeof failureFact>
  #startRecipient?: string
  #cancelOutcomeItem?: string
  #cancel?: CancelProof
  #cancelNotice?: { readonly id: string; readonly text: string }
  #retirementNotices: RetirementNotice[] = []
  #r1m1Before?: { b: Booted; a: Booted }
  #returnExpiry?: RetirementNotice
  #reconcile?: ReconcileProof
  #resumedStart?: { reply: Response; title: string }
  #fixtureStop?: { boot: Booted; held: Response; requestedAt: number; answer: Promise<{ value: StopOutcome } | { error: unknown }> }
  #taskClose?: TaskCloseProof
  #wakeRestart?: { readonly label: string; readonly session: string; readonly call: string; readonly reply: string }
  #s74Original?: { readonly entered: FirstTaskPromptEvent; readonly call: string; readonly response: Response; readonly boot: Booted }
  readonly #s74Starts = new Map<FirstPromptCandidate["name"], FirstPromptCandidate & { readonly response: Response; readonly title: string }>()
  readonly #s74Proved = new Set<FirstPromptCandidate["name"]>()
  /** Every live-read verdict input (`status`, `metadata`), by native identity, re-read stopped before scoring. */
  readonly #attested: (Attested & { readonly side: Side })[] = []
  /**
   * Native receipts that decide whether a row can pass (retirement notices and their replies, a started session's
   * creation and first turn, a peer close notice): each live result, and the same predicate re-run on the stopped file.
   */
  readonly #replays: {
    readonly side: Side; readonly name: string; readonly live: unknown; readonly check: (stopped: StoppedHome) => Promise<unknown>
  }[] = []
  #check2Release?: ClockBeacon
  /** S74's restarted boot's own hook events (its wall/monotonic guard); S75's A beacons around the release and reply. */
  #s74Hook?: { readonly boot: Booted; readonly events: readonly FirstTaskPromptEvent[] }
  #s75Clock?: { readonly begin: ClockBeacon; end?: ClockBeacon }
  /** S74's native IDs when A stopped after its first boot: no earlier admission of either start, no peer session. */
  #s74Before?: StoredIDs
  /** S74's live start project and first-turn results, re-run stopped. */
  readonly #s74Turns = new Map<FirstPromptCandidate["name"], { readonly project: unknown; readonly turn: unknown }>()
  /** A control beacon from the restarted child, taken just after each S74 probe: a monotonic fence for the hook end. */
  readonly #s74Fences = new Map<string, ClockBeacon>()
  /** S74/S75: the controller's continuous wall-clock watch, for every timed comparison (CP-ocp-115 §30). */
  readonly #watch?: ClockWatch
  #check1?: { readonly item: string; readonly recipient: string; readonly context: string; readonly admission: string; readonly record: string }
  /** K's downgrade plans: the pre-K child while it runs (a plain native boot, never a carrier boot). */
  readonly #preK = new Map<Side, Owned>()
  #preKBoots = 0
  /** Each home's last graceful stop of a boot, and its last named `peers` reading with the boot it was read on. */
  readonly #stopPaths = new Map<Side, { readonly child: Owned; readonly path: string }>()
  readonly #peersReadings = new Map<Side, { readonly as: string; readonly child: Owned; readonly text: string }>()
  /** R1H2's hazard: the reserved start's first turn and title, which the pre-K boot's native finisher runs. */
  #preKStart?: { readonly reply: Response; readonly title: string }
  /** K-CTL-6: the user's native Stop on the pre-K build, answered after its held reply is released. */
  #ctl6Stop?: {
    readonly held: Response; readonly requestedAt: number; readonly answer: Promise<{ value: StopOutcome } | { error: unknown }>
    answeredWhileHeld?: { readonly at: number; readonly unanswered: boolean }
  }
  /** NH4 (p): the staged revert's exact boundary and native's answers. */
  #revert?: { readonly messageID: string; readonly staged: unknown; committed?: unknown }
  /** K's copy plans: the third home, its source, the copy record and, after its fresh enrolment, its own identity. */
  #copy?: {
    readonly home: Home; readonly source: Pair; readonly record: unknown; readonly inherited: ReadonlySet<string>; enrolled?: Installed
    /** The copy's own boots: each child, and whether it ran enrolled (an unenrolled boot takes no home lease). */
    readonly boots: { readonly child: Owned; readonly enrolled: boolean; leased?: number }[]
    /** The source's stopped K rows the copy took (equal to the copy's own, read before its first boot). */
    readonly rows: KRows
  }
  /** Each home's database file at its last stop or kill, by native file identity: a copy takes exactly that file. */
  readonly #stoppedFiles = new Map<Side, { readonly database: string; readonly identity: Identity; readonly child: Owned }>()
  readonly #copyNotices: CopyNotice[] = []
  /** NH10 exposed: the killed task u's own stored in-flight claim and the reserved start r, from A's stopped file. */
  #nh10?: { readonly u: string; readonly r: string }
  #exposedRestart?: { readonly unserved: Response; readonly call: string }
  /** NH10's boots that must precede a stored period end: controller and child clock readings around authenticated ready. */
  readonly #expiryBoots: { side: Side; launched: ClockStamp; early: ClockBeacon; ready: ClockStamp; late: ClockBeacon; ends: number[] }[] = []
  /** Each copy-plan `until`: K's budget and the whole measured span, settlement included. */
  readonly #untilSpans: { as: string | null; session: string; budget: number; spent: number; polls: number }[] = []

  /** NH12 (f): the first of B's caller's two relink inputs, armed with its pair once the second is planned. */
  #nh12fFirst?: { readonly step: Extract<Step, { step: "reply" }>; readonly label: string }
  /** NH12 (f)'s t2 close cue, the exact forms of A's report and whether its landing was settled before B's first poll. */
  #nh12fClose?: { readonly label: string; readonly report: Extract<PassiveInput, { kind: "peer" }>["cues"]; readonly holder: string
    settled: boolean; readonly passives: readonly PassiveInput[]; landed?: { readonly id: string; readonly text: string } }
  /** NH12 (c): K's reply to A's cancel notice, armed before the helper can publish B's end (review 01-02, finding 2). */
  #preArmed?: Extract<Step, { step: "reply" }>
  #copyRestarted = false
  #serial = 0

  constructor(homes: Homes, model: Model, installed: Readonly<Record<Pair, Installed>>, caseID: Plan["case"]) {
    this.homes = homes
    this.model = model
    this.installed = installed
    this.caseID = caseID
    if (caseID === s74 || caseID === s75 || caseID === nh10 || caseID === nh10Exposed) this.#watch = new ClockWatch().start()
    const { a, b } = installed
    requireFact(a.service !== b.service && a.grant !== b.grant, "K plan requires distinct fresh enrollments")
    for (const side of ["a", "b"] as const) {
      const record = installed[side]
      this.facts[`${side}.service`] = record.service
      this.facts[`${side}.project`] = record.home.roots.project
      this.facts[`${side}.enrollment.result`] = "enrolled" // Installed values only come from the validated helper result.
    }
  }

  get observation(): Observation {
    // `sessions` (each `session` step's ID by name) and `tools` (each recorded call, a `call` step's or a reply's tool,
    // with its terminal state and native identity) are read by K-FI-H2c (CP-ocp-113 v0.6.57); other verdicts ignore them.
    const sessions = Object.fromEntries([...this.sessions].map(([name, session]) => [name, session.id]))
    const tools = Object.fromEntries([...this.calls].map(([name, { result }]) =>
      [name, { state: result.state, session: result.session, message: result.message, call: result.call }]))
    return { status: this.status, metadata: this.metadata, facts: this.facts, rows: this.snapshots, seeded: this.#seeded, sessions, tools }
  }

  home(side: Side): Home {
    if (side !== "copy") return this.installed[side].home
    requireFact(this.#copy, "The plan's copy home does not exist yet")
    return this.#copy.home
  }

  running(side: Side): Booted {
    const boot = this.boots.get(side)
    requireFact(boot, "The planned home is not running under this controller")
    return boot
  }

  async start(side: Side, boot?: Boot, as?: string) {
    if (boot?.build !== undefined) return this.startPreK(side, boot, as)
    requireFact(!this.boots.has(side) && !this.#preK.has(side), "The planned start would reuse a running child")
    // A new boot supersedes any earlier downgrade reading and stop on this home.
    this.#peersReadings.delete(side)
    this.#stopPaths.delete(side)
    // The timed-boot instrument (`<as>.ready.ms`, `<as>.lag.ms`) was withdrawn with H2c's held boot (K's `3476394fc7`).
    requireFact(as === undefined, "No commissioned boot is named")
    const database = this.#crashDatabase.get(side)
    if (database !== undefined) requireFact(await this.homes.offlineDatabase(this.home(side)) === database,
      "The restart must keep the exact stopped fixture database")
    const cuts = boot?.cuts ?? []
    const fixtureAncestry = process.platform === "win32"
    if (boot?.slowPromptMs !== undefined)
      requireFact(this.caseID === s74 && side === "a" && this.home(side).s74Project && boot.slowPromptMs === s74PromptDelay,
        "Only S74's commissioned A boots can delay a native first prompt")
    const carrier = controlled(this.homes, {
      type: "boot",
      fixtureAncestry,
      cuts: cuts.map(({ cut, action, fire }) => ({ name: cut, action, repeat: fire })),
      kernelSettings: boot?.settings,
      slowPromptMs: boot?.slowPromptMs,
      listenerOff: boot?.listenerOff,
      witnessListener: isR1m1(this.caseID) && side === "b" ? true : undefined,
      listenerFault: listenerLossSide(this.caseID) === side &&
        (this.caseID !== "K-FI-NH11 (h)" || cuts.some((rule) => rule.cut === "k.open.before-cut" && rule.action === "hold"))
        ? true : undefined,
    })
    // CHECK-2 holds N's home lease, which precedes the service: launch only, and prove ready after the plan's release.
    const leaseHeld = cuts.some((rule) => rule.cut === "n.lease.acquired")
    requireFact(!leaseHeld || (this.caseID === check2Case && side === "a" && cuts.length === 1 && cuts[0]!.action === "hold" &&
      cuts[0]!.fire === "once"), "Only CHECK-2's A boot holds N's home lease")
    if (leaseHeld) {
      const child = await this.homes.launch(this.home(side), carrier)
      await carrier.cut("n.lease.acquired", 0, "hold")
      if (fixtureAncestry)
        requireFact(carrier.events.some((event) => event.type === "fixture-ancestry"), "Missing fixture ancestry receipt")
      this.boots.set(side, { child, carrier, cuts })
      this.#unready.set(side, child)
      this.#stopped.delete(side)
      this.#crashDatabase.delete(side)
      return
    }
    // NH10's boots that must start before a stored item period ends carry their own clock record: the child's beacons
    // either side of its authenticated ready, around native's own start time (`peer/scope.ts:190`, before ready).
    const ends = copyCase(this.caseID) ? this.expiryEnds(side) : []
    const launched = fixtureClock()
    let early: ClockBeacon | undefined
    let child: Owned
    if (ends.length) {
      const created = await this.homes.launch(this.home(side), carrier)
      early = await carrier.clockBeacon()
      child = await this.homes.ready(this.home(side), created)
    } else child = await this.homes.start(this.home(side), carrier)
    // `homes.start` returns at the authenticated `/api/info` check of the exact created child (`home.ts` start).
    const ready = fixtureClock()
    if (early) this.#expiryBoots.push({ side, launched, early, ready, late: await carrier.clockBeacon(), ends })
    if (fixtureAncestry)
      requireFact(carrier.events.some((event) => event.type === "fixture-ancestry"), "Missing fixture ancestry receipt")
    const enrolled = side !== "copy" || this.#copy?.enrolled !== undefined
    if (enrolled && this.#guards.size) {
      // CP-ocp-114 N1 (9c6a47fff8): with the run's registry guard held across this boot, its binding stays unproved, so
      // it fences on its free lease, lets it go and runs store-busy; it never cuts `n.lease.acquired` (`unprovedBoot`).
      // The clock beacon is the fence: the child answers it on the same stream after every cut it had already sent.
      const fence = await carrier.clockBeacon()
      const unproved = unprovedBoot(carrier.events.slice(0, fence.cursor))
      await writeNew(path.join(this.homes.run.privateDir, `boot-guard-held-${side}-${this.#guardBoots++}.json`), {
        scope: "An enrolled boot started under the run's held registry guard, read from its carrier stream up to a clock-beacon fence",
        checks: unproved.checks, problems: unproved.problems, fence, birth: child.birth,
      })
      requireFact(!unproved.problems.length, `The guard-held boot was not N1's unproved, lease-fenced start: ${unproved.problems.join("; ")}`)
    }
    // An unenrolled copy's reference names its source's folders: N refuses it home-mismatch before any lease (links off).
    else if (enrolled) await carrier.cut("n.lease.acquired")
    this.boots.set(side, { child, carrier, cuts })
    this.#stopped.delete(side)
    this.#crashDatabase.delete(side)
    if (side === "copy") this.#copy!.boots.push({ child, enrolled: this.#copy!.enrolled !== undefined })
    if (copyCase(this.caseID)) this.beforeExpiry(side, ready.at)
  }

  /**
   * NH10's expiry notices take their ordinary form only when the home started before the item's stored period ended:
   * after it, native's restart form names neither cause (`dispatch.ts` expire). A late start is inconclusive, not a
   * widened cue: the controller's ready time, a bound on the service's own start, must precede the stored end.
   */
  private beforeExpiry(side: Side, readyAt: number) {
    // An early screen only: the timed claim itself is judged stopped, from the boot's clock record (`proveCopy`).
    for (const end of this.expiryEnds(side))
      if (readyAt + STOPPED_TIME_TOLERANCE_MS >= end)
        throw new CaseInconclusive(`The ${side} home started after (or within ${STOPPED_TIME_TOLERANCE_MS} ms of) the item's stored period end; rerun`)
  }

  /** The stored period ends a boot must precede: K-FI-NH10's A restart and unenrolled copy, NH10 exposed's unenrolled copy. */
  private expiryEnds(side: Side): number[] {
    const copied = this.snapshots["a.copied"]
    const ends = this.caseID === nh10 && side !== "b" && copied && !this.#copy?.enrolled
      ? [copied.outbox.find((row) => row.id === outcomeItem(this.metadata, "owed"))?.expires_at]
      : this.caseID === nh10Exposed && side === "copy" && !this.#copy?.enrolled && this.#nh10
        ? this.#copy!.rows.outbox.filter((row) => row.id === this.#nh10!.u || row.id === this.#nh10!.r).map((row) => row.expires_at)
        : []
    requireFact(ends.every((end) => typeof end === "number"), "NH10's stored item period is missing")
    requireFact(this.caseID !== nh10Exposed || side !== "copy" || this.#copy?.enrolled || ends.length === 2,
      "NH10 exposed's copy needs both stored periods, u's and r's")
    return ends as number[]
  }

  /**
   * K's downgrade boot (CP-ocp-113 §15.1): the pre-K source's plain managed start on B's own roots and database. A
   * `checked` permit needs K's own downgrade predicate allowed (`downgradeAllowed`) on the named `b.done` reading of
   * B's last K-aware boot, stopped cleanly since; a `bypass` is the plan's labelled unsafe boot.
   */
  private async startPreK(side: Side, boot: Boot, as?: string) {
    const permit = preKPermit(this.caseID)
    const prek = this.homes.run.prek
    requireFact(permit && prek && side === "b" && as === undefined && boot.build === "pre-K" && Object.keys(boot).join() === "build" &&
      !this.boots.has(side) && !this.#preK.has(side) && !this.#held.has(side) && !this.#unready.has(side),
      "Only K's downgrade plans boot B on the run's verified pre-K source")
    const home = this.home(side)
    const database = await this.homes.offlineDatabase(home)
    const crashed = this.#crashDatabase.get(side)
    if (crashed !== undefined) requireFact(database === crashed, "The pre-K boot must keep the exact stopped fixture database")
    let reading: { readonly as: string; readonly text: string } | undefined
    if (permit === "checked") {
      const last = this.#peersReadings.get(side)
      const stopped = this.#stopPaths.get(side)
      requireFact(last?.as === "b.done" && last.text === this.status["b.done"] && downgradeAllowed(last.text) &&
        stopped?.child === last.child && stopped.path === "registration" && this.#stopped.get(side) === last.child,
        "The pre-K boot needs K's downgrade check allowed on B's last K-aware boot, stopped cleanly since")
      // The same attested .done tool part, re-read on that stopped boot's file: it must still read allowed.
      const entry = this.#attested.filter((value) => value.side === side && value.kind === "tool" && value.name === "b.done")
      requireFact(entry.length === 1, "The downgrade permit needs the one attested b.done reading")
      const [result] = stoppedAttestation(database, entry)
      requireFact(result && result.difference === undefined && result.stopped && "output" in result.stopped &&
        result.stopped.output === last.text && downgradeAllowed(result.stopped.output),
        "FINDING: B's stopped b.done reading differs from the live permit")
      reading = { as: last.as, text: last.text }
    }
    const child = await this.homes.start(home, this.homes.preK(home))
    // The permit is consumed by this boot; a later pre-K boot needs a fresh K-aware reading and stop.
    this.#peersReadings.delete(side)
    this.#stopPaths.delete(side)
    this.#preK.set(side, child)
    this.#crashDatabase.delete(side)
    this.#stopped.delete(side)
    this.facts[`${side}.prek.permit`] = permit
    this.facts[`${side}.prek.pin`] = prek.pin
    await writeNew(path.join(this.homes.run.privateDir, `prek-boot-${++this.#preKBoots}.json`), {
      side, permit, reading, database, pin: prek.pin, pid: child.process.pid, birth: child.birth,
    })
  }

  private async stopPreK(side: Side) {
    const child = this.#preK.get(side)
    requireFact(child && !this.#held.has(side), "Expected this home's running pre-K child")
    if (this.caseID === r1h2Hazard) await this.provePreKStart()
    if (this.caseID === ctl6) requireFact(!this.#ctl6Stop, "K-CTL-6's native Stop must be answered before B stops")
    const stopPath = await this.homes.stop(child)
    this.facts[`${side}.prek.stop`] = stopPath
    this.#preK.delete(side)
    this.#stopped.set(side, child)
    this.#stopPaths.set(side, { child, path: stopPath })
  }

  /** R1H2's hazard: the pre-K build's native finisher created the reserved start's session and ran its first turn. */
  private async provePreKStart() {
    const start = this.#preKStart
    requireFact(start?.reply.recipient && start.reply.text && !start.reply.consumed, "Missing the hazard start's first turn")
    const home = this.home("b")
    await seen(this.model, start.title, 30_000)
    await seen(this.model, start.reply.label, 30_000)
    await idle(home, start.reply.recipient)
    // Positive creation: the exact reserved session holds A's start `s` as its first input, K's row for `s` names it
    // with a stored creation time, and that session's first turn succeeded. Re-run unchanged on B's stopped file.
    const item = outcomeItem(this.metadata, "s")
    const recipient = start.reply.recipient
    const text = start.reply.text
    const created = (source: Source) => peerStartCreated(source, item, this.installed.a.service)
    const turn = (source: Source) => firstTurn(source, recipient, "Fixture H start title", text)
    const creation = await created(home)
    requireFact(creation.recipient === recipient, "The pre-K build created the start in a session other than its exact reservation")
    this.#replay("b", "hazard start creation", creation, created)
    this.#replay("b", "hazard start first turn", await turn(home), turn)
    start.reply.consumed = true
    await writeNew(path.join(this.homes.run.privateDir, "prek-hazard-start.json"), { recipient, item, creation })
    this.#preKStart = undefined
  }

  /** K-CTL-6: the user's Stop on the pre-K build, on B's exact held fixture turn. */
  private async beginCtl6Stop(recipient: string) {
    const held = this.#pending("b", "Fixture CTL6 busy")
    requireFact(this.caseID === ctl6 && this.#preK.has("b") && !this.#ctl6Stop && held?.recipient === recipient && held.unhold,
      "Only K-CTL-6's held turn on the pre-K build receives the native Stop")
    await seen(this.model, held.label)
    this.#ctl6Stop = { held, requestedAt: Date.now(), answer: stopFixtureTurn(this.home("b"), recipient).then(
      (value) => ({ value }), (error: unknown) => ({ error }),
    ) }
  }

  /**
   * K-CTL-6: the native Stop's answer, awaited while the busy turn's model request is still held, so the turn cannot
   * have completed normally before it: an `interrupted` answer then interrupted a running execution, not an idle no-op.
   * Only after that answer is the held request released.
   */
  private async ctl6StopWhileHeld(held: Response) {
    const stop = this.#ctl6Stop
    requireFact(stop?.held === held && held.recipient && held.unhold, "The held turn is not K-CTL-6's stopped turn")
    const answer = await stop.answer
    if ("error" in answer) throw answer.error
    // Nothing cuts the pre-K child here: native answers its own Stop, with the model request unanswered.
    requireFact(answer.value.result === "interrupted", "The pre-K build's native Stop must answer interrupted while the turn is held")
    const unanswered = !this.model.responses().some((response) => response.label === held.label)
    requireFact(unanswered, "K-CTL-6's held model request was answered before the native Stop")
    stop.answeredWhileHeld = { at: answer.value.at, unanswered }
  }

  private async settleCtl6Stop(held: Response) {
    const stop = this.#ctl6Stop
    requireFact(stop?.held === held && held.recipient && stop.answeredWhileHeld, "The released hold is not K-CTL-6's stopped turn")
    const answer = await stop.answer
    if ("error" in answer) throw answer.error
    held.consumed = true
    await idle(this.home("b"), held.recipient)
    await writeNew(path.join(this.homes.run.privateDir, "ctl6-native-stop.json"), {
      recipient: held.recipient, requestedAt: stop.requestedAt, answeredWhileHeld: stop.answeredWhileHeld, ...answer.value,
    })
    this.#ctl6Stop = undefined
  }

  /** A downgrade plan's retirement notices to a home it leaves running (R1H2's A), answered before the final stops. */
  async settleOutstandingNotices() {
    if (!downgradeFamily(this.caseID)) return
    for (const side of ["a", "b"] as const)
      if (this.boots.has(side) && this.#retirementNotices.some((notice) => notice.side === side))
        await this.settleRetirementNotices(side, 120_000)
    requireFact(!this.#retirementNotices.length && !this.#preK.size, "A planned native notice or pre-K child is still outstanding")
  }

  async stop(side: Side, whileHeld = false) {
    if (this.#preK.has(side)) {
      requireFact(!whileHeld, "A pre-K child holds no K cut")
      return this.stopPreK(side)
    }
    const held = this.#held.get(side)
    const wake = wakeBoot(this.caseID)
    if (whileHeld) requireFact(side === "a" && wake?.action === "hold" && held?.name === wake.cut,
      "Only RK2c shutdown permits graceful stop with its exact reached hold")
    else requireFact(!held, "Release the exact armed hold before graceful stop")
    const boot = this.running(side)
    for (const rule of boot.cuts) {
      const hits = boot.carrier.events.filter((event) => event.type === "cut" && event.name === rule.cut && event.action === rule.action).length
      requireFact(hits >= 1 && (rule.fire !== "once" || hits === 1), "Expected actual action at the exact commissioned cut")
      this.facts[`${side}.${rule.cut}.${rule.action}`] = hits
      if (rule.action === "fail") {
        if (this.caseID === s74) {
          requireFact(side === "a" && this.#s74Original?.boot === boot && rule.cut === "k.branch.after-prepass" &&
            rule.fire === "every", "Only S74's first slow boot fails K's prepass")
          continue
        }
        if (wake) {
          requireFact(side === "a" && rule.cut === wake.cut && hits === wake.hits, "RK2c did not reach its exact planned failure count")
          continue
        }
        const fact = this.#failureFact
        requireFact(side === "a" && fact?.cut === rule.cut && hits === fact.hits, "Actual post-rerun cut count disagrees with the requested K failure fact")
        this.facts[fact.name] = hits
        this.#failureFact = undefined
      }
    }
    if (whileHeld) {
      const birth = await liveIncarnation(this.homes, boot.child)
      const started = fixtureClock()
      let stopPath: string
      try { stopPath = await this.homes.stop(boot.child) } catch (error) {
        if (!(error instanceof ForcedFixtureStop)) throw error
        stopPath = "forced"
      }
      // A fallback SIGTERM can exit cleanly on Linux but doesn't establish the ordinary stop while K is held.
      const result = stopPath === "registration" ? "graceful" : stopPath
      this.facts[`${side}.stop`] = result
      this.#held.delete(side) // There is no live hold to release after the owned exit.
      const ended = fixtureClock()
      await writeNew(path.join(this.homes.run.privateDir, "rk2c-stop-held.json"), {
        birth, held, result, stopPath, exitedAt: ended.at, elapsedMs: ended.mono - started.mono,
      })
    } else {
      if (copyCase(this.caseID)) await this.settleCopyNotices(side, undefined, 60_000)
      // K's slice-8 plans: every planned input to this home is answered before it stops; none is left to truncate.
      if (slice8Case(this.caseID)) {
        requireFact(!this.#nh12fFirst, "A planned pair is still outstanding")
        await this.settleSlice8Inputs(side, undefined, stepBudget(60_000))
      }
      const stopPath = await this.homes.stop(boot.child)
      this.#stopPaths.set(side, { child: boot.child, path: stopPath })
      if (copyCase(this.caseID)) {
        await this.#recordStoppedFile(side, boot.child)
        // The copy's boots: unenrolled, N refuses the copied reference before any home lease; enrolled, it takes its own.
        const own = side === "copy" ? this.#copy?.boots.find((value) => value.child === boot.child) : undefined
        if (side === "copy") {
          requireFact(own, "The copy's boot was not recorded")
          own.leased = boot.carrier.events.filter((event) => event.type === "cut" && event.name === "n.lease.acquired").length
          requireFact(own.enrolled ? own.leased === 1 : own.leased === 0,
            own.enrolled ? "The enrolled copy did not take its own home lease once" : "The unenrolled copy took a home lease")
        }
      }
      if (this.#s74Original?.boot === boot) {
        const { entered, response, call } = this.#s74Original
        requireFact(stopPath === "registration" && !this.s74Events(boot, entered.item, "elapsed").length,
          "S74's local first prompt did not stay held through the ordinary stop")
        this.armNativeRestart(side, response, call)
        await writeNew(path.join(this.homes.run.privateDir, "s74-first-hold.json"), { entered, stopPath, birth: boot.child.birth, call })
      }
    }
    this.#forgetBoot(side, boot)
  }

  #forgetBoot(side: Side, boot: Booted) {
    this.#stopped.set(side, boot.child)
    this.boots.delete(side)
    for (const key of this.#armCursors.keys()) if (key.startsWith(`${side}:`)) this.#armCursors.delete(key)
  }

  #label() {
    return `FixtureH${++this.#serial}`
  }

  /**
   * H2c's exact peer input for a cue (`h2cCue`): its exact sender session, and across homes the sender home's clock
   * label. A return names its task, which exists only once its call succeeded; the return's tool call resolves only
   * after that recorded metadata (`reply`'s resolve), so the input cannot arrive before the task is known. The getter
   * reads it at match time and fails closed if it is still absent. A's own prompt is no peer input.
   */
  private h2cPeer(cue: H2cCue) {
    const input = cue.input
    if (!input) return undefined
    const sender = { kind: input.kind, from: this.fixtureSender(input.from, input.fromSide, input.remote),
      ...(input.remote ? { clockLabel: this.home(input.fromSide).name } : {}) }
    if (input.task === undefined) return sender
    const metadata = this.metadata
    const name = input.task
    return { ...sender, get task() { return outcomeItem(metadata, name) } }
  }

  /**
   * K-FI-H2c: A's task call returns once its released first attempt is decided (free) or left owed (held: N's pre-send
   * sample busy). It is recorded here, so B's return, which names the task, and the plan's later record of it can
   * resolve the item; the plan settles A's session only after that record. In the held phase the task is then accepted
   * on its second counted attempt, so N tells A's session a passive delivered notice (`peer/dispatch.ts:620-624`) that
   * native promotes with A's next input: it is allowed there in its one exact form (`allowPassive`).
   */
  private async settleH2cTask(side: Side) {
    const phase = Object.hasOwn(this.facts, "held.window") ? "held" : "free"
    const name = `${phase}.peer`
    requireFact(side === "a" && !this.calls.has(name), "H2c releases A's first claim once in each phase")
    await this.settle("a", foundSession(this.sessions, `a.${phase}.c`, "a").id)
    const call = this.calls.get(name)
    requireFact(call?.side === "a" && call.result.state === "completed" && this.metadata[name],
      "Expected A's actual peer task result after its first claim's release")
    if (phase !== "held") return
    const task = outcomeItem(this.metadata, name)
    this.model.allowPassive("a", { label: this.#label(), reply: "Fixture H2c held delivered read",
      passives: [{ name: "held-delivered", kind: "notice", task, ...deliveredNoticeLayout(task, this.home("b").name) }] })
  }

  /**
   * K-FI-H2c's held phase, just before the guard's release: A's first attempt read live (K-H-PASSIVE's wait-probe
   * shape, `firstAttemptRefusal`), so the deferral the verdict judges is the one N's busy pre-send sample made. The
   * attempt's observation time is overwritten when the retry is decided, so this reading is kept for the added row's
   * record. Since CP-ocp-113 v0.6.57 it is also verdict evidence, by a narrow exception to CP-ocp-115 28's stopped-only
   * rule: K-FI-H2c scores this one pre-release live sample (`held.sample.*`), which the retry overwrites, joined to the
   * stopped task row and the stopped-attested tool call. Nothing else this case scores is live.
   */
  private async h2cFirstAttempt() {
    const call = this.calls.get("held.peer")
    requireFact(call?.side === "a" && call.result.state === "completed" && !this.#h2cFirst,
      "Expected A's actual held-phase peer task result, read once before the guard's release")
    const id = outcomeItem(this.metadata, "held.peer")
    const { session, message, call: part } = call.result
    const row = await until(async () => {
      const found = (await kRowsOf(this.home("a"))).outbox.find((entry) => entry.id === id && entry.local_session === session &&
        entry.local_message === message && entry.local_call === part)
      return found && found.attempts >= 1 && found.in_flight === null ? found : undefined
    }, 5_000, "live typed wait-probe of the held task's first counted attempt")
    const { attempts, delivery, in_flight, first_sent_at, last_attempt_at, next_attempt_at, last_observation } = row
    this.#h2cFirst = { read: fixtureClock(),
      row: { id: row.id, local_session: row.local_session, local_message: row.local_message, local_call: row.local_call,
        attempts, delivery, in_flight, first_sent_at, last_attempt_at, next_attempt_at, last_observation } }
    // The sample K's verdict judges the retry from (CP-ocp-113 v0.6.57: `held.sample.*`, the row's own column names;
    // `at` is this read's clock), with the row's own identity: its item and the native call that made it.
    const observed = (typeof last_observation === "object" && last_observation !== null ? last_observation : {}) as
      { readonly type?: unknown; readonly observation?: unknown; readonly at?: unknown }
    const scalar = (name: string, value: unknown) => {
      requireFact(value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value)), `H2c held sample: ${name} is not a scalar`)
      this.facts[`held.sample.${name}`] = value as string | number | boolean | null
    }
    for (const [name, value] of Object.entries({ at: this.#h2cFirst.read.at, task: row.id, local_session: row.local_session,
      local_message: row.local_message, local_call: row.local_call, attempts, delivery, in_flight, first_sent_at,
      last_attempt_at, next_attempt_at, "observation.type": observed.type ?? null, "observation.text": observed.observation ?? null,
      "observation.at": observed.at ?? null })) scalar(name, value)
    await writeNew(path.join(this.homes.run.privateDir, "h2c-held-first-attempt.json"), {
      scope: "Live typed wait-probe of A's held-phase task just before the guard's release; scored by K-FI-H2c as held.sample.* (the one live input, CP-ocp-115 28's narrow exception), joined to the stopped row", ...this.#h2cFirst,
    })
    const refused = firstAttemptRefusal(row)
    requireFact(refused === undefined, `FINDING: H2c held: A's first attempt was not refused before the guard's release: ${refused}`)
  }

  /**
   * K-FI-H2c: close a phase's fence on A's carrier stream just after its `done`, and keep every `k.claim.after-commit`
   * between the fences (the child's own `at`, `mono` and cut sequence; cuts carry no item ID), so each attempt's claim
   * time is on record. A fence that cannot be read is recorded as such: the record is evidence, not a gate.
   */
  private async h2cClaims(phase: "free" | "held") {
    const fence = this.#h2cFences.get(phase)
    requireFact(fence && !fence.claims, "H2c closes each phase's claim fence once, after it opened")
    const carrier = this.running("a").carrier
    const done = await carrier.clockBeacon()
    try {
      fence.claims = { hits: countedCuts(windowCuts(carrier.events, fence.begin, done), "k.claim.after-commit").hits
        .map(({ at, mono, sequence, action }) => ({ at, mono, sequence, action })) }
    } catch (error) {
      fence.claims = { problem: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * K-FI-H2c's added row's raw times (`h2c-added-row.json`, `h2cAddedRow`), written after both stopped reads and before
   * the verdict, so the co-owner's retry bound can be re-judged from them without rerunning. Also kept for the case's
   * evidence file. A record, never a gate: absent inputs are recorded as null with their source.
   */
  private async writeH2cAddedRow() {
    const input = (phase: "free" | "held"): H2cPhaseInput => {
      const item = this.metadata[`${phase}.peer`]?.id
      const task = typeof item === "string" ? this.snapshots.a?.outbox.find((row) => row.id === item) : undefined
      const call = this.calls.get(`${phase}.peer`)
      return {
        task,
        receivedAtB: task ? this.snapshots.b?.receipts.find((row) => row.id === task.id)?.time_created : undefined,
        claims: this.#h2cFences.get(phase)?.claims ?? { problem: "the phase's claim fences were not both taken" },
        first: phase === "held" ? this.#h2cFirst : undefined,
        inTurn: call ? { state: call.result.state, delivery: this.metadata[`${phase}.peer`]?.delivery ?? null } : undefined,
      }
    }
    // The passive inputs the model served on A, one entry per answered request (the held delivered notice, if any).
    const served = new Map<number, readonly { readonly name: string; readonly digest: string }[]>()
    for (const entry of this.model.observations())
      if (entry.side === "a" && entry.passives?.length && !served.has(entry.call)) served.set(entry.call, entry.passives)
    const record = {
      scope: "K-FI-H2c's added row: the raw times to re-judge its retry bound without rerunning, after both stopped reads",
      case: this.caseID, run: this.homes.run.id,
      ...h2cAddedRow(this.facts, { free: input("free"), held: input("held") }, peerDefaults.retrySteps[0]!, RETRY_SLACK_MS),
      passivesServedOnA: [...served.entries()].map(([call, passives]) => ({ call, passives })),
    }
    await writeNew(path.join(this.homes.run.privateDir, "h2c-added-row.json"), record)
    this.#h2cRecord = record
  }

  /**
   * K-FI-H2c's record of A's task (the `until` on A's `c` for the task returned): B's return reaches that session first,
   * so it is answered, and the session idle, before any status poll there. A poll's prompt promoted into the same turn
   * as the return would take its answer. Inside the step's one budget (`settleWithin`).
   */
  private async settleH2cReturn(session: string, left: (what: string) => number) {
    const phase = /^a\.(free|held)\.c$/.exec(session)?.[1]
    requireFact(phase, "H2c records only A's peer task, on its own session")
    const replies = this.#replies.filter((reply) => reply.side === "a" && reply.cue === `Fixture H2c ${phase} peer back` && !reply.consumed)
    requireFact(replies.length === 1, "Expected B's one return to A's task, armed and unanswered")
    await settleWithin(replies, left, async (reply, within) => {
      await seen(this.model, reply.label, within)
      reply.consumed = true
    }, async () => {
      await idle(this.home("a"), foundSession(this.sessions, session, "a").id)
    })
  }

  private fixtureSender(session: string, side: Side, remote = true, project = "FixtureProject") {
    const id = foundSession(this.sessions, session, side).id
    return remote ? `fixture:fixture%2Fscripted%3Adefault@${project}:${id}:Local%20device:${this.home(side).name}`
      : `fixture:scripted@${project}:${id}`
  }

  /**
   * `from`: NH10 exposed's copy resumes the turn its source A was killed in; the call was A's, on A's address.
   * `environment`: the copy's exact changed-environment update, which native adds after the restart marker there.
   */
  private armNativeRestart(side: Side, unfinished: Response, call: string, from?: Pair, environment?: string) {
    requireFact(unfinished.recipient && !this.#wakeRestart && (from === undefined) === (environment === undefined) &&
      (from === undefined || side === "copy"), "The interrupted call needs its one original native session")
    this.model.abandonCompletion(from ?? side, unfinished.label)
    unfinished.consumed = true
    const label = this.#label()
    const reply = "Fixture resume acknowledged"
    this.model.enqueue(side, {
      label,
      cue: { role: "native-restart", after: unfinished.label, ...(from ? { from } : {}), ...(environment ? { environment } : {}) },
      reply: { text: reply },
    })
    this.#wakeRestart = { label, session: unfinished.recipient, call, reply }
  }

  /**
   * NH10 exposed: the kill bound to u's own stored claim. A's stopped file holds exactly one task row for the killed
   * call, claimed in flight once and never decided, and the start r it sent before; no other outbound row.
   */
  private async bindExposedClaim(database: string, caller: string, call: string) {
    const rows = offline(database)
    const r = outcomeItem(this.metadata, "r")
    const claimed = rows.outbox.filter((row) => row.local_session === caller && row.local_call === call)
    requireFact(claimed.length === 1, "A's stopped file must hold the killed call's one stored claim")
    const u = claimed[0]!
    requireFact(u.kind === "task" && u.delivery === "owed" && u.in_flight !== null && u.attempts === 1 && u.id !== r &&
      rows.outbox.length === 2 && rows.outbox.some((row) => row.id === r && row.kind === "start"),
      "The kill must bind u's own committed claim, in flight and undecided, beside the start r")
    this.#nh10 = { u: u.id, r }
    await writeNew(path.join(this.homes.run.privateDir, "nh10-killed-claim.json"), {
      call, caller, u: { id: u.id, delivery: u.delivery, in_flight: u.in_flight, attempts: u.attempts, first_sent_at: u.first_sent_at,
        expires_at: u.expires_at }, r,
    })
  }

  /** A notice body's fixed text between its native timestamps (each rendered at time 0, then split there). */
  private spans(text: string, times: number) {
    const spans = text.split(InterlinkText.localTime(0))
    requireFact(spans.length === times + 1, "Unexpected native notice layout")
    return spans
  }

  /**
   * The plan's reply to a copy-plan notice. The copy rule's holder notice (`notice.endedBy`, cause `copy`) names the
   * other home by N's label, or by its ServiceID when N holds no label at the sweep (`InterlinkPeerScope.serverLabel`):
   * two exact designed alternatives, the observed one recorded. NH10's expiry is rendered from A's stopped `a.copied`
   * row: A names B and its last attempt; the copy, whose links are off, names B by ServiceID and N's home-mismatch cause.
   */
  private armCopyNotice(side: Side, step: Extract<Step, { step: "reply" }>) {
    const reply = step.with
    requireFact("text" in reply && !step.hold, "A copy plan's notice reply is a plain text answer")
    if (step.to === COPY_CLOSED) {
      const owner = this.caseID === copyOwner
      requireFact(side === "copy" && this.#copy && (owner || this.caseID === nh10), "Only the copy's holder notice says the task belongs to its home")
      const task = outcomeItem(this.metadata, owner ? "t" : "inbound")
      const holder = foundSession(this.sessions, owner ? "b.holder" : "a.holder", owner ? "b" : "a").id
      const other: Pair = owner ? "a" : "b"
      const options = ([["label", this.home(other).name], ["service", this.installed[other].service]] as const)
        .map(([name, peer]) => ({ name, task, spans: this.spans(InterlinkText.notice.endedBy(task, peer, 0, "copy"), 0) }))
      return this.#armCopyNotices({ side, label: this.#label(), recipient: holder, reply: reply.text, options })
    }
    requireFact(this.caseID === nh10 && (side === "a" || side === "copy"), "Only NH10's two homes' expiry replies are commissioned")
    const owed = outcomeItem(this.metadata, "owed")
    const caller = foundSession(this.sessions, "a.caller", "a").id
    const row = this.snapshots["a.copied"]?.outbox.find((candidate) => candidate.id === owed)
    requireFact(row && row.kind === "task" && row.delivery === "owed" && row.in_flight === null && row.local_session === caller,
      "NH10's owed item must be A's stopped owed task, not in flight")
    const observed = object(row.last_observation).observation
    const last = side === "a" ? typeof observed === "string" ? observed : undefined : InterlinkText.peer.linksOffNote(copyMismatch)
    const peer = side === "a" ? this.home("b").name : this.installed.b.service
    const text = InterlinkText.peer.outcome.expired({ id: owed, kind: row.kind, task: null, expires_at: 0,
      first_sent_at: row.first_sent_at === null ? null : 0, admission: row.admission }, peer, false, 0, last)
    return this.#armCopyNotices({ side, label: this.#label(), recipient: caller, reply: reply.text,
      options: [{ name: "expiry", task: owed, spans: this.spans(text, 1) }] })
  }

  /**
   * NH10 exposed, the harness's to answer (K's note): before the copy's first boot, the two inherited items' expiry
   * notices to A's caller, rendered from the stopped rows the copy took. u was claimed in flight when A was killed, so
   * the copy's recovery leaves it uncertain (exposed); r keeps its stored delivery and admission. Both may be told and
   * promoted together, so they are a pair.
   */
  private armExposedExpiries() {
    const ids = this.#nh10
    const copy = this.#copy
    requireFact(ids && copy && !copy.enrolled && !this.#copyNotices.length, "NH10 exposed arms its two expiries once, before the copy's first boot")
    const caller = foundSession(this.sessions, "a.caller", "a").id
    const last = InterlinkText.peer.linksOffNote(copyMismatch)
    const notices = ([ids.u, ids.r] as const).map((id): CopyNotice => {
      const row = copy.rows.outbox.find((candidate) => candidate.id === id)
      requireFact(row && row.local_session === caller && (row.delivery === "owed" || row.delivery === "uncertain"),
        "NH10 exposed's inherited items must be A's caller's live items")
      const exposed = row.delivery === "uncertain" || row.in_flight !== null
      const text = InterlinkText.peer.outcome.expired({ id, kind: row.kind, task: null, expires_at: 0,
        first_sent_at: row.first_sent_at === null ? null : 0, admission: row.admission }, this.installed.b.service, exposed, 0, last)
      const times = exposed && row.admission !== "reserved" && row.first_sent_at !== null ? 2 : 1
      return { side: "copy", label: this.#label(), recipient: caller, reply: "Fixture expiry read",
        options: [{ name: id === ids.u ? "u" : "r", task: id, spans: this.spans(text, times) }] }
    })
    this.#armCopyNotices(...notices)
  }

  /** NH10 exposed, after the copy's enrolment: its one copy-rule notice to A's caller, naming u and r in either order. */
  private armCopiedNotice() {
    const ids = this.#nh10
    requireFact(ids && this.#copy?.enrolled && !this.#copyNotices.length, "NH10 exposed arms its copied notice once, after the enrolment")
    const caller = foundSession(this.sessions, "a.caller", "a").id
    const orders = [["u-first", [ids.u, ids.r]], ["r-first", [ids.r, ids.u]]] as const
    this.#armCopyNotices({ side: "copy", label: this.#label(), recipient: caller, reply: "Fixture copied read",
      options: orders.map(([name, order]) => ({ name, task: order[0], spans: this.spans(InterlinkText.peer.outcome.copied(order), 0) })) })
  }

  #armCopyNotices(...notices: CopyNotice[]) {
    requireFact(notices.length === 1 || (notices.length === 2 && notices[0]!.side === notices[1]!.side &&
      notices[0]!.recipient === notices[1]!.recipient && notices[0]!.reply === notices[1]!.reply &&
      notices.every((notice) => notice.options.length === 1) && notices[0]!.options[0]!.task !== notices[1]!.options[0]!.task),
      "Only a real pair of notices to the same session may share one answer")
    for (const notice of notices) {
      const other = notices.find((candidate) => candidate !== notice)
      const exact = (option: CopyNotice["options"][number]) => ({ task: option.task, spans: option.spans })
      const cue: Intent["cue"] = notice.options.length === 1
        ? { role: "notice", ...exact(notice.options[0]!), ...(other ? { paired: { label: other.label, cue: exact(other.options[0]!) } } : {}) }
        : { role: "either", options: notice.options.map((option) => ({ name: option.name, cue: { role: "notice" as const, ...exact(option) } })) }
      this.model.enqueue(notice.side, { label: notice.label, cue, reply: { text: notice.reply } })
      this.#copyNotices.push(other ? { ...notice, pair: other.label } : notice)
    }
  }

  /**
   * Answered copy-plan notices: the scripted model's own match (and the alternative it names), the recipient idle, then
   * the exact notice and its successful reply selected by native identity, re-run unchanged on the stopped file.
   */
  private async settleCopyNotices(side: Side, recipient: string | undefined, within: number | (() => number)) {
    const due = this.#copyNotices.filter((notice) => notice.side === side && (recipient === undefined || notice.recipient === recipient))
    for (const notice of due) {
      const observed = await seen(this.model, notice.label, typeof within === "function" ? within() : within)
      const option = notice.options.length === 1 ? notice.options[0] : notice.options.find((value) => value.name === observed.alternative)
      requireFact(option, "The copy notice's waking input matched none of its designed alternatives")
      await idle(this.home(side), notice.recipient)
      const exact = { task: option.task, spans: option.spans }
      const select = (source: Source) =>
        nativeNoticeReceipt(source, notice.recipient, option.task, (text) => matchesNotice(text, exact), notice.reply)
      const receipt = await select(this.home(side))
      this.#replay(side, `copy notice ${notice.label}`, receipt, select)
      await writeNew(path.join(this.homes.run.privateDir, `notice-proof-${notice.label}.json`), {
        side, option: option.name, pair: notice.pair ?? null, receipt,
      })
      this.#copyNotices.splice(this.#copyNotices.indexOf(notice), 1)
    }
  }

  /** NH10 exposed: the copy's native restart of A's killed turn, answered once on the copy's own address. */
  private async settleCopyRestart() {
    const restart = this.#wakeRestart
    if (this.caseID !== nh10Exposed || !restart || this.#copyRestarted) return
    await seen(this.model, restart.label, 60_000)
    await idle(this.home("copy"), restart.session)
    this.#copyRestarted = true
  }

  private s74Events(boot: Booted, item: string | undefined, phase: FirstTaskPromptEvent["phase"]) {
    return boot.carrier.events.filter((event) => event.type === "s74-first-prompt" && event.phase === phase &&
      (item === undefined || event.item === item)).map((event) => {
      requireFact(typeof event.item === "string" && /^msg_[A-Za-z0-9_-]+$/.test(event.item) &&
        typeof event.session === "string" && /^ses_[A-Za-z0-9_-]+$/.test(event.session) && typeof event.text === "string" &&
        typeof event.at === "number" && Number.isSafeInteger(event.at) && typeof event.mono === "number" && Number.isSafeInteger(event.mono),
        "Invalid native first-prompt IPC from the exact owned child")
      return { type: "s74-first-prompt", phase, item: event.item, session: event.session, text: event.text,
        at: event.at, mono: event.mono } satisfies FirstTaskPromptEvent
    })
  }

  private s74Cue(name: FirstPromptCandidate["name"], item: string) {
    const peer = name === "peer"
    return { role: "fixture-input", text: s74Bodies[name], peer: { kind: "task", task: item,
      from: this.fixtureSender(peer ? "b.caller" : "a.caller", peer ? "b" : "a", peer),
      ...(peer ? { clockLabel: this.home("b").name } : {}) },
    } satisfies Extract<Intent["cue"], { role: "fixture-input" }>
  }

  private s74Reservation(name: FirstPromptCandidate["name"]): FirstPromptCandidate {
    const before = this.snapshots["a.before"]
    const original = this.#s74Original
    requireFact(before && original, "S74 must use its stopped A reservation, not a guessed live lookup")
    let item: string
    let recipient: string
    let text: string | undefined
    if (name === "local") {
      const rows = before.localRows.filter((row) => row.kind === "task" && row.created && row.admitted === "pending" && row.state === "open")
      const row = rows[0]
      requireFact(rows.length === 1 && row && row.id === original.entered.item && row.recipient_session === original.entered.session &&
        row.sender_session === original.response.recipient && row.sender_call === original.call && row.payload?.text === original.entered.text,
        "The stopped native start must be the exact held local tool's reservation")
      item = row.id
      recipient = row.recipient_session
      text = row.payload?.text
    } else {
      item = outcomeItem(this.metadata, "peer")
      recipient = stoppedReservation(before, item, this.installed.b.service)
      text = before.peerRows.find((row) => row.id === item && row.peer_service === this.installed.b.service)?.payload?.text
    }
    const cue = this.s74Cue(name, item)
    requireFact(typeof text === "string" && matchesFixtureInput(text, cue), "The native start's exact stored payload must match the plan")
    return { name, item, recipient, cue }
  }

  private async s74HoldLocal() {
    const boot = this.running("a")
    const response = this.#pending("a", "Fixture begin local")
    requireFact(!this.#s74Original && response?.call?.name === "local" && response.recipient === foundSession(this.sessions, "a.caller", "a").id,
      "S74 must observe the actual in-turn local start before stopping its preparation")
    const issued = await seen(this.model, response.label)
    const entered = await until(async () => {
      const entries = this.s74Events(boot, undefined, "entered")
      requireFact(entries.length <= 1, "The failed K branch must not have prepared another first task")
      return entries[0]
    }, 20_000, "S74's actual native local first-prompt hook")
    requireFact(matchesFixtureInput(entered.text, this.s74Cue("local", entered.item)) && !this.s74Events(boot, entered.item, "elapsed").length,
      "The local start must still be held in its exact native first-prompt hook")
    this.#s74Original = { entered, call: `FixtureCall${issued.call}`, response, boot }
  }

  /**
   * K's probe, no more: native's account of the reserved session (`exists`, `prompted`, `at`) and, from the slow hook's
   * own events, `hooked` (entered and not left) and `entered` (epoch ms, `null` if not). K's verdict judges them. The
   * harness keeps only its instrument's integrity (one exact hook event per phase, the whole delay, the same boot) and,
   * after a first prompt lands, the start's title and first turn, which are the harness's to answer.
   */
  private async s74Probe(step: Extract<Step, { step: "probe" }>) {
    const home = this.home("a")
    const boot = this.running("a")
    const name = s74PeerProbes.includes(step.as) ? "peer" : "local"
    const planned = this.#s74Starts.get(name)
    requireFact(step.home === "a" && planned && this.#s74Original && boot !== this.#s74Original.boot &&
      [...s74LocalProbes, ...s74PeerProbes].includes(step.as) && !Object.hasOwn(this.facts, `${step.as}.exists`),
      "S74 native probe must use the known restarted reservation")
    // Every hook event this boot's child has reported so far, kept before any check, so a failed probe shows which first
    // preparation the hook actually held. A record only: it decides nothing.
    const hook = [...this.s74Events(boot, undefined, "entered"), ...this.s74Events(boot, undefined, "elapsed")]
    await writeNew(path.join(this.homes.run.privateDir, `s74-hook-${step.as}.json`), {
      planned: { name, item: planned.item, recipient: planned.recipient },
      at: fixtureClock(),
      events: hook,
      birth: boot.child.birth,
    })
    requireFact(!this.#s74Hook || this.#s74Hook.boot === boot, "S74's probes must read one restarted boot's hook")
    this.#s74Hook = { boot, events: hook }
    const before = await liveIncarnation(this.homes, boot.child)
    // The controller's stamp as the read is issued: a presence bound must be the request's start, not its return
    // (`probeReservedSession` stamps `.at` after the response, so a row made during the read would falsely contradict
    // a correct miss).
    this.facts[`${step.as}.issued`] = fixtureClock().at
    const probe = await probeReservedSession(home, planned.recipient, planned.item)
    const entries = this.s74Events(boot, planned.item, "entered")
    const finished = this.s74Events(boot, planned.item, "elapsed")
    // A beacon from the same child, after the probe returned: its monotonic reading fences the probe for the stopped proof.
    this.#s74Fences.set(step.as, await boot.carrier.clockBeacon())
    const after = await liveIncarnation(this.homes, boot.child)
    requireFact(before.pid === after.pid && before.born === after.born, "The S74 probe crossed a fixture boot")
    const [entered] = entries
    const [end] = finished
    requireFact(entries.length <= 1 && finished.length <= 1 && (!end || entered) &&
      entries.every((event) => event.session === planned.recipient && matchesFixtureInput(event.text, planned.cue)) &&
      (!end || (end.session === entered!.session && end.text === entered!.text && end.mono - entered!.mono >= s74PromptDelay)),
      "The fixture hook's events for this reservation must be exact, one per phase, and hold the whole delay")
    this.facts[`${step.as}.exists`] = probe.exists
    this.facts[`${step.as}.prompted`] = probe.prompted
    this.facts[`${step.as}.at`] = probe.at
    this.facts[`${step.as}.hooked`] = entered !== undefined && end === undefined
    this.facts[`${step.as}.entered`] = entered?.at ?? null
    await writeNew(path.join(this.homes.run.privateDir, `s74-probe-${step.as}.json`), { entered, finished, probe, before, after })
    if (step.as.endsWith(".after") && probe.prompted && !this.#s74Proved.has(name)) {
      const reply = planned.response.text
      requireFact(reply, "The reserved start's planned first reply is missing")
      await seen(this.model, planned.title)
      await this.settle("a", planned.recipient)
      const project = await startedInProject(home, foundSession(this.sessions, "a.caller", "a").id, planned.recipient)
      const turn = await firstTurn(home, planned.recipient, s74Title, reply)
      this.#s74Turns.set(name, { project, turn })
      this.#s74Proved.add(name)
    }
  }

  async proveSetupLinked(side: Side, phase: "initial" | "after-controls") {
    const home = this.home(side)
    this.running(side)
    const caller = await session(home, this.#label())
    const name = `${side}.setup.${phase}`
    const result = await until(async () => {
      const { result } = await this.call(side, caller, "session_status", { mode: "peers" }, true)
      requireFact(result.state === "completed", "Native setup status did not complete")
      return meets({ links: "on" }, result.output) ? result : undefined
    }, 60_000, `actual linked setup at ${side}`)
    this.status[name] = result.output
    this.#attestTool(side, name, result, "session_status")
  }

  async proveFreshEnrolled(side: Side) {
    requireFact(!this.boots.has(side), "The first-enrolled-boot case starts with the home stopped")
    const { present } = offline(await this.homes.offlineDatabase(this.home(side)))
    requireFact(!present.scope && !present.outbox && !present.receipts && !present.peerColumns,
      "The first-enrolled-boot case must show no K footprint in the stopped home")
    this.facts[`${side}.setup.noPriorKStorage`] = true
  }

  #record(side: Side, name: string, result: ToolResult, tool: Tool) {
    requireFact(!this.calls.has(name), "Duplicate recorded planned call")
    this.calls.set(name, { side, result })
    this.status[name] = result.output
    this.#attestTool(side, name, result, tool)
    if (tool === "interlink" && result.state === "completed" && typeof result.metadata === "object" && result.metadata !== null)
      this.metadata[name] = object(result.metadata)
  }

  #attestTool(side: Side, name: string, result: ToolResult, tool: Tool) {
    this.#attested.push({ kind: "tool", side, name, tool, session: result.session, call: result.call, message: result.message,
      state: result.state, output: result.output, ...(result.state === "completed" ? { metadata: result.metadata } : {}) })
  }

  /**
   * K's `copy` (K-FI-NH10, NH10 exposed, END-COPY-OWNER): the stopped source home's whole folder, byte for byte, into a
   * third home on the manifest's copy port (`Homes.copy`). A crashed source's exact registration was retired at `killed`;
   * the copy takes that exact stopped database. The copy holds the source's sessions as they were at this point.
   */
  private async copyHome(step: Extract<Step, { step: "copy" }>) {
    const from = step.from
    requireFact(from === "a" || from === "b", "A copy's source is one of the two enrolled fixture homes")
    requireFact(copyCase(this.caseID) && step.to === "copy" && !this.#copy && !this.boots.has(from) && !this.#preK.has(from) &&
      !this.#held.has(from) && !this.#unready.has(from), "Only K's copy plans copy one stopped fixture home, once")
    const source = this.home(from)
    // The exact file the source's last stop or kill left: same path and the same native file, before and after.
    const database = await this.homes.offlineDatabase(source)
    const stopped = this.#stoppedFiles.get(from)
    const crashed = this.#crashDatabase.get(from)
    requireFact(stopped && stopped.database === database && stopped.child === this.#stopped.get(from) &&
      (crashed === undefined || crashed === database), "The copy must take the exact database its source stopped with")
    const calibration = await calibrateIdentity(this.homes.run.privateDir)
    const before = await fileIdentity(database)
    requireFact(sameFile(stopped.identity, before), "The source's database was replaced after its stop")
    const rows = offline(database)
    const ids = storedIDs(database)
    const { home, record } = await this.homes.copy(source, "FixtureCopy", (config) => this.model.copyConfig(config, from),
      [this.model.password])
    requireFact(sameFile(before, await fileIdentity(database)), "The source's database was replaced during the copy")
    // The copy's own database, read before any boot: the source's stopped K rows and native sessions and inputs.
    const target = await this.homes.offlineDatabase(home)
    const copied = offline(target)
    const copiedIDs = storedIDs(target)
    requireFact(canonicalJSON(copied) === canonicalJSON(rows) &&
      canonicalJSON([...copiedIDs.sessions].sort()) === canonicalJSON([...ids.sessions].sort()) &&
      canonicalJSON([...copiedIDs.inputs].sort()) === canonicalJSON([...ids.inputs].sort()),
      "The copy's database does not hold its source's stopped rows")
    const inherited = new Set([...this.sessions].flatMap(([name, value]) => value.side === from ? [name] : []))
    // Each inherited name's session, the same ID, held in both stopped files.
    for (const name of inherited) {
      const id = foundSession(this.sessions, name, from).id
      requireFact(ids.sessions.has(id) && copiedIDs.sessions.has(id), `The copy does not hold the source's session ${name}`)
    }
    // `offlineDatabase` proved `database` is this root's canonical path; the record names files by the home's roots.
    const relative = path.relative(source.roots.home, source.roots.database)
    const files = record.files.filter((file) => file.path === relative || file.path === `${relative}-wal`)
    requireFact(files.some((file) => file.path === relative), "The copy record must hash the source's main database file")
    this.#copy = { home, source: from, record, inherited, boots: [], rows }
    if (this.caseID === nh10Exposed) {
      const pending = this.#exposedRestart
      requireFact(pending && from === "a", "NH10 exposed's copy resumes A's one killed turn")
      this.#exposedRestart = undefined
      this.armNativeRestart("copy", pending.unserved, pending.call, "a", copyEnvironment(source, home))
    }
    this.facts["copy.project"] = home.roots.project
    this.facts["copy.at"] = record.endedAt
    await writeNew(path.join(this.homes.run.privateDir, "copy-binding.json"), {
      scope: "The copy's source database bound from its last stop through the copy; the copy read stopped before its first boot",
      source: from, database, identity: { stop: stopped.identity, before, calibration }, files,
      rows: digest(canonicalJSON(rows)), sessions: ids.sessions.size, inputs: ids.inputs.size, inherited: [...inherited],
    })
  }

  /**
   * The copy plans' adapter witnesses (not K's verdicts): every armed notice answered; the copy's boots as planned,
   * unenrolled without a home lease and links off for N's home-mismatch, enrolled with its own; NH10 exposed's copy
   * resumed A's killed turn once, text only, on its own stopped file.
   */
  private async proveCopy() {
    const copy = this.#copy
    requireFact(copy && !this.#copyNotices.length, "A copy plan's armed notice was not answered")
    const plannedBoots = this.caseID === copyOwner ? [true] : [false, true]
    requireFact(copy.boots.map((boot) => boot.enrolled).join() === plannedBoots.join() && copy.boots.every((boot) => boot.leased !== undefined),
      "The copy's boots differ from the plan's: unenrolled first (NH10s), then enrolled")
    let off: unknown
    if (this.caseID !== copyOwner) {
      off = links(this.status["copy.off.own"] ?? "")
      requireFact(object(off).type === "links-off" && object(off).cause === copyMismatch,
        "The unenrolled copy's links line must name N's home-mismatch for the copied reference")
    }
    let ownerReturn: unknown
    if (this.caseID === copyOwner) {
      // The original B's exact return, joined by its own ID through both stopped files: B's accepted outbox return for
      // T, A's T naming it, A's typed peer row, and native's attested input with its one successful reply.
      const t = outcomeItem(this.metadata, "t")
      const returned = outcomeItem(this.metadata, "return")
      const atA = this.snapshots.a
      const atB = this.snapshots.b
      requireFact(atA && atB, "END-COPY-OWNER needs A's and the original B's stopped snapshots")
      const caller = foundSession(this.sessions, "a.caller", "a").id
      const holder = foundSession(this.sessions, "b.holder", "b").id
      const sent = atB.outbox.filter((row) => row.id === returned)
      requireFact(sent.length === 1 && sent[0]!.kind === "return" && sent[0]!.task === t && sent[0]!.delivery === "accepted" &&
        sent[0]!.local_session === holder && sent[0]!.peer_service === this.installed.a.service,
        "FINDING: the original B's stopped outbox does not hold the one accepted return for T")
      const task = atA.outbox.find((row) => row.id === t)
      requireFact(task?.return_id === returned && task.task_state === "returned" && task.local_session === caller,
        "FINDING: A's stopped task does not name the original B's return")
      const row = atA.peerRows.filter((candidate) => candidate.id === returned)
      requireFact(row.length === 1 && row[0]!.kind === "return" && row[0]!.task === t && row[0]!.recipient_session === caller &&
        row[0]!.peer_service === this.installed.b.service && row[0]!.peer_session === holder,
        "FINDING: A's stopped typed row for the return does not tie it to T, the caller and the original holder")
      const answered = this.#replies.find((response) => response.side === "a" && response.cue === "Fixture owner back")
      requireFact(answered?.input?.role === "fixture-input" && answered.text !== undefined, "Expected A's one armed return reply")
      const input = answered.input
      const stoppedA: StoppedHome = { home: this.home("a"), stopped: await this.homes.offlineDatabase(this.home("a")) }
      ownerReturn = {
        task: t, item: returned,
        native: await peerInputReceipt(stoppedA, returned, caller, { service: this.installed.b.service, session: holder },
          { kind: "return", task: t }, (text) => matchesFixtureInput(text, input), answered.text),
      }
    }
    let restart: unknown
    if (this.caseID === nh10Exposed) {
      const restarted = this.#wakeRestart
      requireFact(restarted && this.#copyRestarted && !this.boots.has("copy"), "NH10 exposed's copy must have resumed A's killed turn")
      const stoppedCopy: StoppedHome = { home: copy.home, stopped: await this.homes.offlineDatabase(copy.home) }
      const receipt = await stoppedRestartReceipt(stoppedCopy, restarted.session, restarted.call, restarted.reply, "kill")
      // The changed-environment update the model saw after the marker is native's own stored row, strictly between the
      // marker and the successful reply: one system row there, with exactly the copy's rendering.
      const updates = (await fixtureRows<{ seq: number; data: string }>(stoppedCopy,
        "SELECT seq, data FROM session_message WHERE session_id = ? AND type = 'system' AND seq > ? AND seq < ? ORDER BY seq",
        restarted.session, receipt.markerSeq, receipt.answerSeq)).map((row) => ({ seq: row.seq, data: object(JSON.parse(row.data)) }))
      const expected = copyEnvironment(this.home(copy.source), copy.home)
      requireFact(updates.length === 1 && updates[0]!.data.text === expected && object(updates[0]!.data.metadata).notice === "instructions",
        "The copy's stored changed-environment update is not the one exact rendering between the restart marker and its reply")
      restart = { ...receipt, environment: { seq: updates[0]!.seq, digest: digest(expected) } }
    }
    if (this.caseID === nh10 || this.caseID === nh10Exposed) await this.proveExpiryBoots()
    await writeNew(path.join(this.homes.run.privateDir, "copy-proof.json"), {
      boots: copy.boots.map(({ enrolled, leased, child }) => ({ enrolled, leased, pid: child.process.pid, birth: child.birth })),
      off: off ?? null, restart: restart ?? null, ownerReturn: ownerReturn ?? null, untils: this.#untilSpans,
    })
  }

  /**
   * NH10's boot-before-expiry claim, on the host clock. Native picks its ordinary expiry wording only when the stored
   * period end is not before its own start time, read at construction before ready (`peer/scope.ts:190`,
   * `peer/dispatch.ts:771-779`); the exact armed wording shows which branch native took, not that the clock was sound.
   * Here: the stored end must follow the child's own beacon after ready (a later reading than native's start), outside
   * a band of both processes' offset ranges and the controller's watch over the whole boot and the wait to the end. A
   * blind or uncovered watch, or a margin inside the band, is unsettled: the case is inconclusive, never widened.
   */
  private async proveExpiryBoots() {
    requireFact(this.#watch, "NH10's boot timing needs the controller's clock watch")
    const watch = this.#watch.stop()
    const planned = this.caseID === nh10 ? ["a", "copy"] : ["copy"]
    requireFact(this.#expiryBoots.map((boot) => boot.side).join() === planned.join(),
      "NH10's timed boots differ from the plan's: each boot before the stored period end, once")
    const facts: TimedFact[] = []
    const boots = this.#expiryBoots.map((boot) => {
      const span = watchOver(watch, boot.launched.at, boot.late.at)
      const clocks: Clocks = {
        guards: [
          pairGuard(`${boot.side} child's beacons around ready`, [boot.early, boot.late]),
          pairGuard("controller launch and ready", [boot.launched, boot.ready]),
          // The boot itself, where native read its start time: the watch's offset range over it widens every band.
          { kind: `controller watch over the ${boot.side} boot`, drift: span.range, low: boot.launched.at, high: boot.late.at, pairs: span.samples },
        ],
        watch,
      }
      const judged: TimedFact[] = [
        span.covered && !span.blind.length
          ? judgeOrder(`${boot.side}'s boot ran forward on the host clock`, boot.late.at, boot.launched.at, "controller launch", clocks)
          : { fact: `${boot.side}'s boot ran forward on the host clock`, stored: boot.late.at, cut: boot.launched.at, cutLabel: "controller launch",
            margin: boot.late.at - boot.launched.at, band: null, label: "inconclusive", basis: "wall",
            why: span.covered ? `the clock watch sampled no tick for ${span.blind[0]!.gap} ms during the boot` : "the clock watch did not cover the boot" },
        ...boot.ends.map((end) =>
          judgeOrder(`${boot.side}'s native start before the stored period end`, end, boot.late.at, `${boot.side} child's ready beacon`, clocks)),
      ]
      const own: TimedFact[] = judged.map((fact) => fact.label !== "mismatch" ? fact : {
        // Neither reading contradicts native: the ready beacon is only a later bound on native's own start, and a boot
        // that reads backwards is a clock step. Either leaves the boot-before-end claim unsettled, never failed.
        ...fact, label: "inconclusive" as const,
        why: "a later upper bound crossing the period end, or a boot reading backwards, settles nothing about native's start",
      })
      facts.push(...own)
      return { side: boot.side, launched: boot.launched, early: boot.early, ready: boot.ready, late: boot.late, ends: boot.ends, facts: own }
    })
    const { failed, unsettled } = timedOutcome(facts)
    await writeNew(path.join(this.homes.run.privateDir, "stopped-times.json"), {
      scope: "NH10's boots before each stored period end, from the child's ready beacon, under both processes' offset ranges and the controller's clock watch",
      tolerance: STOPPED_TIME_TOLERANCE_MS, watch: watchSummary(watch), boots, facts,
    })
    requireFact(!failed.length, `FINDING: ${failed.map((fact) => `${fact.fact} (${fact.label})`).join("; ")}`)
    if (unsettled.length)
      throw new CaseInconclusive(`NH10's boot timing cannot settle: ${unsettled.map((fact) => `${fact.fact} (${fact.why})`).join("; ")}`)
  }

  /** A copy plan's stopped or killed home: its exact database file, by native identity, for a later copy. */
  async #recordStoppedFile(side: Side, child: Owned) {
    const database = await this.homes.offlineDatabase(this.home(side))
    this.#stoppedFiles.set(side, { database, identity: await fileIdentity(database), child })
  }

  /** The stopped copy's one fresh enrolment (K's `helper copy enroll`): N's own helper, as A and B were enrolled. */
  private async enrollCopy(side: Side, step: Extract<Step, { step: "helper" }>) {
    const copy = this.#copy
    requireFact(side === "copy" && copy && !copy.enrolled && !step.background && !step.when && step.as === "enrolment" &&
      !this.boots.has("copy"), "Only the stopped copy's one fresh enrolment is commissioned")
    const result = await peerHelper(this.homes, copy.home, "enroll", { fixtureAncestry: process.platform === "win32" })
    requireFact(result.code === 0 && result.result !== undefined, "The copy's fresh enrolment did not succeed; see private logs")
    const enrolled = await enrolledReference(this.homes, copy.home, result.result)
    requireFact(enrolled.service !== this.installed.a.service && enrolled.service !== this.installed.b.service &&
      enrolled.grant !== this.installed[copy.source].grant, "The copy's enrolment reused an original identity")
    copy.enrolled = enrolled
    this.facts["copy.service"] = enrolled.service
    this.facts[`${step.as}.result`] = "enrolled"
    await writeNew(path.join(this.homes.run.privateDir, "copy-enrolment.json"), {
      source: copy.source, service: enrolled.service, grant: enrolled.grant, binding: enrolled.binding, profile: enrolled.profile,
    })
  }

  /**
   * Co-owner check 1: with every home stopped, N's own issuer and guarded writer publish A's later profile end. Before it,
   * stopped B names the exact pending uncreated start and its scope for A; the receipt binds that scope's admission.
   */
  private async publishProfileEnd(side: "a") {
    const a = this.#stopped.get(side)
    requireFact(isCheck1(this.caseID) && a && !this.boots.size && this.#crashDatabase.has("b") && !this.#check1 &&
      !Object.hasOwn(this.facts, "profile-end.at"), "Expected check 1's one stopped profile end")
    // `offlineDatabase` proves each home stopped and its roots intact; only B's stopped K rows are read.
    await this.homes.offlineDatabase(this.home("a"))
    const before = offline(await this.homes.offlineDatabase(this.home("b")))
    const item = outcomeItem(this.metadata, "s")
    const recipient = stoppedReservation(before, item, this.installed.a.service)
    const scopes = before.scopes.filter((scope) => scope.peer_service === this.installed.a.service)
    requireFact(scopes.length === 1 && scopes[0]!.state !== "ended", "Stopped B must hold one live scope for A before the profile end")
    const receipt = await laterProfileEnd(this.homes, a, this.installed.a)
    requireFact(receipt.admission === scopes[0]!.admission, "The published profile end does not name B's stored admission for A")
    this.#check1 = { item, recipient, context: scopes[0]!.context, admission: receipt.admission, record: receipt.record }
    await writeNew(path.join(this.homes.run.privateDir, "n-fixture-later-profile-end.json"), {
      ...receipt, before: { item, recipient, scope: scopes[0] } })
    this.facts["profile-end.at"] = receipt.at
  }

  /** Check 1's adapter witnesses (not K's verdict): the positive's end names this record; the control's cause is store-busy. */
  private proveCheck1() {
    const proof = this.#check1
    const b = this.snapshots.b
    requireFact(proof && b, "Check 1 needs its stopped profile end and B's stopped final rows")
    const scope = b.scopes.find((row) => row.peer_service === this.installed.a.service && row.context === proof.context)
    requireFact(scope && scope.admission === proof.admission, "Stopped B lost the scope the profile end named")
    if (this.caseID === "K-H-CHECK-1") {
      requireFact(scope.state === "ended" && canonicalJSON(scope.reason) === canonicalJSON({ what: "ended", records: [proof.record] }),
        "B's scope did not end by exactly the published profile-end record")
    } else {
      const off = links(this.status["b.off"] ?? "")
      requireFact(off?.type === "links-off" && off.cause === InterlinkNetworkText.failure("store-busy"),
        "The control's links-off cause is not N's store-busy observation")
      requireFact(scope.state !== "ended" && stoppedReservation(b, proof.item, this.installed.a.service) === proof.recipient,
        "The control's scope ended or its reservation changed")
    }
  }

  /** The live notice's qualifiers come from the stopped reader's own row selector, so both reads check the same things. */
  async #attestNotice(side: Side, name: string, session: string, notice: { readonly id: string; readonly text: string }) {
    const facts = await liveNoticeFacts(this.home(side), notice.id)
    this.#attested.push({ kind: "notice", side, name, session, id: notice.id, text: notice.text, facts })
  }

  /** A live count of native notices: its selector and exact matched IDs, re-counted from the stopped home before scoring. */
  async #countNotices(side: Side, name: string, session: string, task: string | undefined, selector: string,
    match: (text: string) => boolean) {
    const ids = await countedNotices(this.home(side), session, task, match)
    this.#attested.push({ kind: "count", side, name, session, task: task ?? null, selector, match, ids })
    this.facts[name] = ids.length
  }

  /**
   * Before scoring: every live-read verdict input re-read from its stopped home (CP-113 §2.20: a part can be republished
   * after it first completed). The stopped values are what the verdict scores; any difference is a finding to report.
   */
  private async attestStopped() {
    const results = []
    // Every home with a registered input, the copy included (its own stopped file).
    for (const side of ["a", "b", ...(this.#copy ? ["copy" as const] : [])] as const) {
      const entries = this.#attested.filter((entry) => entry.side === side)
      if (!entries.length) continue
      const file = await this.homes.offlineDatabase(this.home(side))
      results.push(...stoppedAttestation(file, entries).map((result) => ({ side, ...result })))
    }
    const differences = results.filter((result) => result.difference !== undefined)
    await writeNew(path.join(this.homes.run.privateDir, "stopped-attestation.json"), {
      scope: "Each live-read verdict input re-read from its stopped home before scoring; the verdict scores the stopped values",
      count: results.length, differences: differences.length,
      entries: results.map(({ side, entry, stopped, difference }) => ({ side, kind: entry.kind, name: entry.name, difference,
        live: digest(canonicalJSON(attestedRecord(entry))), stopped: stopped === undefined ? null : digest(canonicalJSON(stopped)),
        ...(difference ? { entry: attestedRecord(entry), stopped } : {}) })),
    })
    requireFact(!differences.length, `FINDING: ${differences.length} live verdict input(s) differ from the stopped database; see stopped-attestation.json`)
    for (const { entry, stopped } of results) {
      if (entry.kind === "tool" && stopped && "output" in stopped) {
        this.status[entry.name] = stopped.output
        if (entry.name in this.metadata && stopped.state === "completed") this.metadata[entry.name] = object(stopped.metadata)
      } else if (entry.kind === "notice" && stopped && "text" in stopped && typeof stopped.text === "string") this.status[entry.name] = stopped.text
      else if (entry.kind === "count" && stopped && "ids" in stopped) this.facts[entry.name] = stopped.ids.length
    }
    return results.length
  }

  #replay<T>(side: Side, name: string, live: T, check: (stopped: StoppedHome) => Promise<T>) {
    requireFact(!this.#replays.some((replay) => replay.name === name), `Duplicate stopped replay ${name}`)
    this.#replays.push({ side, name, live, check })
  }

  /**
   * CP-ocp-115 §28: every registered live native receipt re-run unchanged on its home's stopped file before scoring. A
   * difference, or a predicate that no longer holds stopped, is a finding to report, never reconciled.
   */
  private async proveStoppedReplays() {
    const results: { side: Side; name: string; equal: boolean; live: unknown; stopped?: unknown; error?: string }[] = []
    for (const side of [...new Set(this.#replays.map((replay) => replay.side))]) {
      const home = this.home(side)
      const file = await this.homes.offlineDatabase(home)
      for (const replay of this.#replays.filter((value) => value.side === side)) {
        try {
          const stopped = await replay.check({ home, stopped: file })
          results.push({ side, name: replay.name, equal: canonicalJSON(stopped) === canonicalJSON(replay.live), live: replay.live, stopped })
        } catch (error) {
          results.push({ side, name: replay.name, equal: false, live: replay.live, error: error instanceof Error ? error.message : String(error) })
        }
      }
    }
    await writeNew(path.join(this.homes.run.privateDir, "stopped-replays.json"), {
      scope: "Each live native receipt that gates a row, re-run unchanged on its home's stopped file", results,
    })
    const unequal = results.filter((result) => !result.equal)
    requireFact(!unequal.length, `FINDING: ${unequal.map((result) => `${result.side} ${result.name}`).join("; ")} differ stopped; see stopped-replays.json`)
    return results.length
  }

  /**
   * CP-ocp-115 §30: S74's and S75's timed claims from A's stopped rows. A stored creation time bounds a row's existence
   * at a cut; a history row's time is its delivery, never its enqueue. Every order is judged on the host wall clock
   * within the band of each process's offset range plus the controller watch's steps. A contradiction or a derived K
   * input unequal to its live value fails; anything the stored times cannot settle makes the run inconclusive.
   */
  private async proveStoppedTimes() {
    requireFact(!this.boots.has("a"), "The stopped timing proof reads A stopped")
    const file = await this.homes.offlineDatabase(this.home("a"))
    const stopped = { home: this.home("a"), stopped: file }
    requireFact(this.#watch, "The timing proof needs the controller's clock watch")
    const watch = this.#watch.stop()
    const cut = (name: string) => {
      const value = this.facts[name]
      requireFact(typeof value === "number", `The timing proof needs the recorded ${name}`)
      return value
    }
    let clocks: Clocks
    let facts: TimedFact[]
    let derived: ReturnType<typeof derivedFact>[] = []
    let replays: { readonly name: string; readonly equal: boolean }[] = []
    if (this.caseID === s74) {
      const hook = this.#s74Hook
      const local = this.#s74Starts.get("local")
      const peer = this.#s74Starts.get("peer")
      const before = this.#s74Before
      requireFact(hook && local && peer && before, "S74's timing proof needs both reservations, the first stop's IDs and the restarted boot's hook")
      const fences = { localHeld: this.#s74Fences.get("local.held"), localLinked: this.#s74Fences.get("local.linked") }
      requireFact(fences.localHeld && fences.localLinked, "S74's timing proof needs the child's beacons after the held and linked probes")
      clocks = {
        guards: [pairGuard("A's restarted-boot hook events", hook.events),
          pairGuard("controller release and linked stamps", [
            { at: cut("release"), mono: cut("release.mono") }, { at: cut("linked.at"), mono: cut("linked.at.mono") }])],
        watch,
      }
      const timing = s74Timing({
        events: hook.events, local, peer, before, clocks, live: this.facts,
        fences: { localHeld: fences.localHeld, localLinked: fences.localLinked },
        stored: storedTimes(file, { sessions: [peer.recipient, local.recipient], kernel: [peer.item, local.item], inputs: [peer.item, local.item] }),
        stamps: { release: cut("release"), peerHeld: cut("peer.held.at"), peerLinked: cut("peer.linked.issued"), localAfter: cut("local.after.at"), peerAfter: cut("peer.after.at") },
      })
      facts = timing.facts
      derived = timing.derived      // The harness's own first-turn facts, re-run unchanged on the stopped file and equal to their live results.
      replays = await Promise.all(([local, peer] as const).map(async (start) => {
        const live = this.#s74Turns.get(start.name)
        requireFact(live, `S74's ${start.name} start's live first turn was not recorded`)
        const project = await startedInProject(stopped, foundSession(this.sessions, "a.caller", "a").id, start.recipient)
        const turn = await firstTurn(stopped, start.recipient, s74Title, start.response.text ?? "")
        return { name: `${start.name} start project and first turn`,
          equal: canonicalJSON({ project, turn }) === canonicalJSON({ project: live.project, turn: live.turn }) }
      }))
    } else {
      const proof = this.#taskClose
      const clock = this.#s75Clock
      requireFact(proof?.item && proof.receipt && clock?.end, "S75's timing proof needs A's notice receipt and both A beacons")
      clocks = { guards: [pairGuard("A's beacons around the release and reply", [clock.begin, clock.end])], watch }
      // The live selector, re-run unchanged: exact cue, caller and task, B's attested service and holder, and the next
      // assistant's successful exact reply. Its whole receipt must equal the live one.
      const service = this.installed.b.service
      const notice = await nativeNoticeReceipt(stopped, proof.caller, proof.task, (text) => matchesFixtureInput(text, proof.cue),
        proof.reply, { service, session: proof.holder })
      replays = [{ name: "S75 notice receipt and reply", equal: canonicalJSON(notice) === canonicalJSON(proof.receipt) }]
      const reply = "reply" in notice ? notice.reply : undefined
      requireFact(reply, "S75's stopped notice receipt must carry its reply")
      // K's typed close row at A, joined by ID to its caller, task and authenticated peer.
      const row = offline(file).peerRows.filter((candidate) => candidate.id === notice.id)
      requireFact(row.length === 1 && row[0]!.kind === "notice" && row[0]!.notice === "stopped" && row[0]!.task === proof.task &&
        row[0]!.recipient_session === proof.caller && row[0]!.peer_service === service && row[0]!.peer_session === proof.holder,
        "FINDING: S75's stopped K notice row does not tie to the caller, task and B's holder")
      const stored = storedTimes(file, { kernel: [notice.id] })
      const release = cut("b.release.at")
      facts = [
        judgeOrder("A's K notice row created after B's release", stored.kernel.get(notice.id)?.time_created, release, "b.release.at", clocks),
        judgeOrder("A's notice delivered after B's release", notice.time, release, "b.release.at", clocks),
        judgeOrder("A's reply after its notice", reply.time, notice.time, "notice's history time", clocks),
      ]
    }
    const { failed, unsettled } = timedOutcome(facts)
    const unequal = derived.filter((fact) => fact.label === "different" || fact.label === "contradicted")
    const undecided = derived.filter((fact) => fact.label === "inconclusive")
    const replayed = replays.filter((replay) => !replay.equal)
    await writeNew(path.join(this.homes.run.privateDir, "stopped-times.json"), {
      scope: "Timed claims and K's live inputs from A's stopped rows, under each process's offset range and the controller's clock watch",
      tolerance: STOPPED_TIME_TOLERANCE_MS, guards: clocks.guards, watch: watchSummary(watch), facts, derived, replays,
    })
    requireFact(!failed.length && !unequal.length && !replayed.length, `FINDING: ${[
      ...failed.map((fact) => `${fact.fact} (${fact.label})`), ...unequal.map((fact) => `${fact.name} ${fact.label}`),
      ...replayed.map((replay) => `${replay.name} differs stopped`)].join("; ")}`)
    if (unsettled.length || undecided.length)
      throw new CaseInconclusive(`Stored times cannot settle: ${[...unsettled.map((fact) => `${fact.fact} (${fact.why})`),
        ...undecided.map((fact) => `${fact.name}`)].join("; ")}`)
  }
  reply(side: Side, step: Extract<Step, { step: "reply" }>) {
    // K's copy plans: a home's own notice (an expiry, the copy rule's holder notice), armed before the boot that tells it.
    if (copyCase(this.caseID) && (step.to === COPY_CLOSED || step.to === notDelivered)) return this.armCopyNotice(side, step)
    if (this.caseID === nh12f && side === "b" && nh12fPair.includes(step.to as never)) return this.armNh12fPair(step)
    if (this.#preArmed !== undefined) {
      requireFact(this.caseID === nh12c && step === this.#preArmed, "Only NH12 (c)'s planned cancel reply was armed ahead of its step")
      this.#preArmed = undefined
      return
    }
    const label = this.#label()
    const strict = strictCue(this.caseID)
    // K's copy plans: A's inbound task from B's caller (NH10), and B's holder's return to A (END-COPY-OWNER).
    const copyPeer = this.caseID === nh10 && side === "a" && step.to === "Fixture held"
      ? { kind: "task" as const, from: this.fixtureSender("b.caller", "b"), clockLabel: this.home("b").name }
      : this.caseID === copyOwner && side === "a" && step.to === "Fixture owner back"
        ? { kind: "return" as const, task: outcomeItem(this.metadata, "t"), from: this.fixtureSender("b.holder", "b"),
          clockLabel: this.home("b").name }
        : undefined
    // NH10 exposed's in-turn task is A's own prompt (a plain exact cue); every other copy-plan A reply is a peer input.
    requireFact(!copyCase(this.caseID) || side !== "a" || copyPeer || (this.caseID === nh10Exposed && step.to === "Fixture begin u"),
      "A copy plan's A reply must be its exact peer input")
    const slow = this.caseID === s74 && side === "a" && (step.to === s74Bodies.local || step.to === s74Bodies.peer)
      ? this.s74Reservation(step.to === s74Bodies.local ? "local" : "peer") : undefined
    const resumed = this.caseID === s72Control && side === "b"
    const start = resumed && step.to === "Fixture S72 start"
    const message = this.caseID === "K-H-PASSIVE" || this.caseID === "K-H-PASSIVE control" ||
      this.caseID === "K-FI-R1M1 no candidate" || waitingCase(this.caseID) !== undefined || (resumed && step.to === "Fixture S72 message")
    const returned = side === "a" && this.caseID === "K-FI-H2d control"
    const closeMessage = this.caseID === s75 && side === "a" && step.to === "Fixture S75 note"
    const localWake = side === "a" && wakeBoot(this.caseID) && step.to === "Fixture RK2c wake"
    // K's downgrade plans: B's own prompts are plain; R1H2's hazard start is the reservation the pre-K boot finishes.
    const localPrompt = downgradeFamily(this.caseID) && side === "b" && downgradeLocalPrompts.has(step.to)
    const preKStart = this.caseID === r1h2Hazard && side === "b" && step.to === "Fixture R1H2 start"
    // H2c: B's local exchange and the added row's peer inputs, each cue bound to its exact sender (`h2cCue`).
    const h2c = this.caseID === h2cCase ? h2cCue(step.to) : undefined
    requireFact(this.caseID !== h2cCase || (h2c && side === h2c.side && ("tool" in step.with) === h2c.tool && !step.hold),
      "Unexpected H2c reply operand")
    const peer = copyPeer ?? (h2c ? this.h2cPeer(h2c) : strict && (side === "b" || returned) && this.caseID !== s74 && !localPrompt ? {
      kind: returned ? "return" as const : message ? "message" as const : "task" as const,
      ...(returned ? { task: outcomeItem(this.metadata, "t") } : start || preKStart ? { task: outcomeItem(this.metadata, "s") } : {}),
      from: this.fixtureSender(returned ? "b.h" : "a.caller", returned ? "b" : "a"),
      clockLabel: this.home(returned ? "b" : "a").name,
    } : closeMessage ? {
      kind: "message" as const, from: this.fixtureSender("b.s", "b"), clockLabel: this.home("b").name,
    } : localWake ? { kind: "message" as const, from: this.fixtureSender("a.x", "a", false) } : undefined)
    const cue: Intent["cue"] = slow?.cue ?? (strict ? {
      role: "fixture-input", text: step.to,
      ...(peer ? { peer } : {}),
    } : { role: "user", text: step.to })
    const reply = step.with
    if ("tool" in reply) {
      requireFact(!step.hold, "The first tranche does not hold a deferred tool response")
      armTool(this.model, side, label, cue, {
        tool: reply.tool,
        resolve: async () => {
          // B may receive before A's tool part commits. Resolve only from that real terminal result, never from B's request.
          await until(async () => {
            for (const value of Object.values(reply.args))
              if (typeof value === "object" && !Array.isArray(value) && "item" in value && !this.metadata[value.item])
                return
            return true
          }, 15_000, "actual source tool-success metadata")
          const args = resolvePlanArgs(reply.args, this.observation, this.sessions)
          this.#bind(side, args)
          return args
        },
      })
      this.#replies.push({ side, label, cue: step.to, call: { name: reply.as, tool: reply.tool }, input: cue })
    } else {
      const held = step.hold ? Promise.withResolvers<void>() : undefined
      this.model.enqueue(side, { label, cue, reply, hold: held?.promise })
      const response: Response = { side, label, cue: step.to, text: reply.text, unhold: held?.resolve, input: cue }
      if (slow) {
        requireFact(!held && !this.#s74Starts.has(slow.name), "Expected one native first-turn reply and title per reservation")
        response.recipient = slow.recipient
        const title = this.#label()
        this.model.enqueue(side, { label: title, cue: { ...slow.cue, role: "title" }, reply: { text: s74Title } })
        this.#s74Starts.set(slow.name, { ...slow, response, title })
      }
      if (localWake) response.recipient = foundSession(this.sessions, "a.y", "a").id
      if (preKStart) {
        requireFact(peer && !held && !this.#preKStart, "Expected the hazard's one reserved start reply and title")
        response.recipient = this.reservedB()
        const title = this.#label()
        this.model.enqueue("b", { label: title, cue: { role: "title", text: step.to, peer }, reply: { text: "Fixture H start title" } })
        this.#preKStart = { reply: response, title }
      }
      if (waitingCase(this.caseID)) {
        requireFact(side === "b" && message && !held && waitingCase(this.caseID) !== "end" &&
          step.to === "Fixture K-H-WAITING message", "Only the two waiting controls commission a B message reply")
        response.recipient = foundSession(this.sessions, "b.r", "b").id
      }
      if (resumed) {
        requireFact(peer && !held && (start || message), "Expected exactly the pending B message or reserved start reply")
        response.recipient = start ? this.reservedB() : foundSession(this.sessions, "b.r", "b").id
        if (start) {
          requireFact(!this.#resumedStart, "The reserved start already has its exact first reply and title")
          const title = this.#label()
          this.model.enqueue("b", { label: title, cue: { role: "title", text: step.to, peer }, reply: { text: "Fixture H start title" } })
          this.#resumedStart = { reply: response, title }
        }
      }
      this.#replies.push(response)
    }
  }

  /**
   * NH12 (f): B's caller's two relink inputs (A's return, its Stop's report), planned while A is stopped and armed
   * together once both are planned: each alone, or both in one promoted turn, answered and consumed once.
   */
  private async armNh12fPair(step: Extract<Step, { step: "reply" }>) {
    requireFact(!step.hold && "text" in step.with && !this.boots.has("a"), "NH12 (f)'s relink inputs are plain replies planned while A is stopped")
    const label = this.#label()
    const first = this.#nh12fFirst
    if (!first) {
      requireFact(step.to === nh12fPair[0], "Expected K's return input first")
      this.#nh12fFirst = { step, label }
      return
    }
    requireFact(step.to === nh12fPair[1] && "text" in first.step.with && !this.#nh12fClose, "Expected K's t2 close input (report or round) second")
    const second = { step, label }
    // t2's close at B is exactly one of two designed inputs (K's plan): A's report, "Task <t2> was stopped on <A>." from
    // a.h2 on A for t2, or, reconcile first, A's round, "Reconciled with <A> ..." with one t2 line, "Task <t2> was stopped
    // there ...". A's sender may print its project as the label or the stored ID: both exact forms of a.h2 on A are
    // admitted, nothing else.
    // b.caller also receives up to three passive inputs that wake nothing but native promotes with whatever is pending
    // (the pair, a status poll's prompt, its tool continuation) or into a continuation of a running turn:
    // - reconcile first, A's t2 report, about an earlier state;
    // - t3's delivered notice, when B's retry made more than one counted attempt (`peer/dispatch.ts:619-623`);
    // - a passive round whose one finding is t3's (no record, still being prepared, running), when the relink's round
    //   has no waking line for this caller.
    // Each is allowed only in its exact native form, at most once (`allowPassive`); a request carrying only them gets
    // one optional reply. Each served one is then bound to its own stored record (`bindNh12fPassives`). Before B's first
    // status poll the harness also waits for t2's report to land (`settleNh12fReport`).
    const t2 = outcomeItem(this.metadata, "t2")
    const a = this.home("a").name
    const holder = foundSession(this.sessions, "a.h2", "a").id
    const project = await fixtureProjectID(this.home("a"), holder)
    const report = ["FixtureProject", project].map((as) => ({ text: InterlinkText.peer.closed(t2, a, "stopped"),
      peer: { kind: "notice" as const, from: this.fixtureSender("a.h2", "a", true, as), task: t2, clockLabel: a } }))
    const time = InterlinkText.localTime(0)
    const head = InterlinkText.peer.reconciled(a, 0, []).split(time)
    const timed = InterlinkText.peer.reconcile.closed(t2, "stopped", 0).split(time)
    requireFact(head.length === 2 && timed.length === 2, "Unexpected exact native reconcile round layout")
    const exact: ExactPeerInput[] = [{ name: "report-first", kind: "item", cues: report },
      { name: "reconcile-first", kind: "round", head, task: t2, lines: [timed, [InterlinkText.peer.reconcile.closed(t2, "stopped", undefined)]] }]
    const earlier = InterlinkText.peer.history.earlier
    const spec = (planned: typeof first) => ({ text: planned.step.to, excludes: earlier,
      ...(planned === second ? { exact } : {}) })
    for (const [own, other] of [[first, second], [second, first]] as const) {
      const reply = own.step.with as { readonly text: string }
      const cue = { role: "user" as const, ...spec(own), paired: { label: other.label, ...spec(other) } }
      this.model.enqueue("b", { label: own.label, cue, reply })
      this.#replies.push({ side: "b", label: own.label, cue: own.step.to, text: reply.text, input: cue })
    }
    const t3 = outcomeItem(this.metadata, "t3")
    const [before, one, ...extra] = InterlinkText.peer.outcome.delivered(t3, a, 0, 0).split(time)
    const [, seven] = InterlinkText.peer.outcome.delivered(t3, a, 0, -7 * 60_000).split(time)
    const between = one?.slice(0, one.indexOf("1")) ?? ""
    const after = one?.slice(one.indexOf("1") + 1) ?? ""
    requireFact(before && one && !extra.length && between && after && seven === `${between}7${after}`,
      "Unexpected exact native delivered-notice layout")
    const noRecord = InterlinkText.peer.reconcile.noRecord(t3, a, 0).split(time)
    const conflict = InterlinkText.peer.reconcile.noRecordConflict(t3, a, 0).split(time)
    requireFact(noRecord.length === 2 && conflict.length === 2, "Unexpected exact native round finding layout")
    const passives: PassiveInput[] = [
      { name: "t2-report-earlier", kind: "peer", cues: report, history: earlier },
      { name: "t3-delivered", kind: "notice", task: t3, before, between, after },
      // A round's notice is per round (`peer/reconcile.ts:313-326`), and one relink can run more than one page.
      { name: "t3-round", kind: "round", head, task: t3, repeats: true, lines: [noRecord, conflict,
        [InterlinkText.peer.reconcile.running(t3)], [InterlinkText.peer.reconcile.reserved(t3)]] },
    ]
    await this.cleanNh12fSends()
    this.model.allowPassive("b", { label: this.#label(), passives, reply: "Fixture passive read" })
    this.#nh12fClose = { label: second.label, report, holder, settled: false, passives }
    this.#nh12fFirst = undefined
  }

  /**
   * NH12 (f), before B stops: every passive input occurrence the model served at B (`allowPassive`, one per answered
   * request, by its exact text's digest) is bound to its own distinct native record in B's caller with that exact
   * text, and the binding is re-read on the stopped file (identity and digest; placement in inbox or history may move).
   * - t2's earlier-state report: only in the reconcile-first order, and only the input `settleNh12fReport` landed.
   * - t3's delivered notice: native's stored notice for t3 (marker keyed by its own ID), and the one K told for t3
   *   after more than one counted attempt.
   * - a t3-only round: a stored notice; each served occurrence takes a distinct record with its exact text (rounds are
   *   per round, and two can render alike, so equal digests are interchangeable and assigned in ID order).
   * A passive input that was never served needs nothing.
   */
  private async bindNh12fPassives() {
    const close = this.#nh12fClose
    requireFact(close?.settled && close.landed, "NH12 (f)'s passive inputs are bound after t2's report was settled")
    // One record per answered request: a paired answer records its passives on both of its cues' observations.
    const calls = new Map<number, readonly { readonly name: string; readonly digest: string }[]>()
    for (const entry of this.model.observations())
      if (entry.side === "b" && entry.passives?.length && !calls.has(entry.call)) calls.set(entry.call, entry.passives)
    const served = [...calls.values()].flat().map(({ name, digest }) => ({ name, digest }))
      .sort((x, y) => x.name.localeCompare(y.name) || x.digest.localeCompare(y.digest))
    const t2 = served.filter((entry) => entry.name === "t2-report-earlier")
    requireFact(!t2.length || (this.facts["nh12f.order"] === "reconcile-first" && t2.length === 1 &&
      t2[0]!.digest === passiveDigest(close.landed.text)),
      "FINDING: NH12 (f) served an earlier-state t2 report that is not the one passive report landed in the reconcile-first order")
    const caller = foundSession(this.sessions, "b.caller", "b").id
    const t3 = outcomeItem(this.metadata, "t3")
    const bind = async (source: Source) => {
      const bound: { name: string; id: string; digest: string }[] = t2.length ? [{ name: t2[0]!.name, id: close.landed!.id, digest: t2[0]!.digest }] : []
      for (const name of ["t3-delivered", "t3-round"] as const) {
        const wanted = served.filter((entry) => entry.name === name)
        if (!wanted.length) continue
        const passive = close.passives.find((entry) => entry.name === name)!
        const stored = (await nativeStoredNotices(source, caller, name === "t3-delivered" ? t3 : undefined, (text) => isPassiveText(text, passive)))
          .map((row) => ({ id: row.id, digest: passiveDigest(row.text) })).sort((x, y) => x.id.localeCompare(y.id))
        const taken = new Set<string>()
        for (const { digest } of wanted) {
          const row = stored.find((candidate) => candidate.digest === digest && !taken.has(candidate.id))
          requireFact(row, `FINDING: NH12 (f) served passive ${name} has no distinct stored native notice with its exact text in B's caller`)
          taken.add(row.id)
          bound.push({ name, id: row.id, digest })
        }
        if (name === "t3-delivered") {
          const out = (await kRowsOf(source)).outbox.filter((row) => row.id === t3)
          requireFact(wanted.length === 1 && out.length === 1 && out[0]!.attempts > 1 && out[0]!.told === bound.at(-1)!.id,
            "FINDING: NH12 (f) t3's served delivered notice is not the one K told after a retried attempt")
        }
      }
      return bound
    }
    const live = await bind(this.home("b"))
    this.#replay("b", "NH12 (f) served passive inputs", live, bind)
    this.facts["nh12f.passives"] = served.map((entry) => entry.name).join(",")
    await writeNew(path.join(this.homes.run.privateDir, "nh12f-passives.json"), { served, bound: live })
  }

  /**
   * NH12 (f), when its pair is armed (A stopped, B live): t1's and t2's sends were each decided accepted on one counted
   * attempt, so neither has a retried-delivery notice and B's view already holds each task accepted (no reconcile
   * finding can name them later). The passive inputs B's caller may still receive are then exactly those `allowPassive`
   * names. A labelled live wait input, re-read on the stopped file; an unclean setup is INCONCLUSIVE, not a finding.
   */
  private async cleanNh12fSends() {
    const tasks = (["t1", "t2"] as const).map((name) => ({ name, id: outcomeItem(this.metadata, name) }))
    const read = async (source: Source) => {
      const { outbox } = await kRowsOf(source)
      return tasks.map(({ name, id }) => {
        const row = outbox.find((entry) => entry.id === id)
        return { name, attempts: row?.attempts ?? null, told: row?.told ?? null,
          decided: row?.last_observation?.type === "decided" ? row.last_observation.observation : null }
      })
    }
    const live = await read(this.home("b"))
    if (!live.every((row) => row.attempts === 1 && row.told === null && row.decided === "accepted"))
      throw new CaseInconclusive(`NH12 (f)'s first sends were not each accepted on one attempt: ${JSON.stringify(live)}`)
    this.#replay("b", "NH12 (f) clean first sends", live, read)
  }

  /**
   * NH12 (f), before B's first status poll on its caller: t2's report from a.h2 has landed at B (K admitted it and
   * native holds its input under its ID: a labelled live wait input, inside the step's budget), and it is the input the
   * close's designed order says: the active report (report first) or the exact passive item (reconcile first). Re-run
   * on the stopped file. A report that never lands in the window is a failed step; one of the wrong kind is a FINDING.
   */
  private async settleNh12fReport(left: (what: string) => number) {
    const close = this.#nh12fClose
    requireFact(close && !close.settled, "NH12 (f)'s t2 report is settled once, after its close is armed")
    const observed = this.model.observations().filter((entry) => entry.side === "b" && entry.label === close.label)
    requireFact(observed.length === 1 && (observed[0]!.alternative === "report-first" || observed[0]!.alternative === "reconcile-first"),
      "NH12 (f)'s t2 close matched neither designed order")
    const order = observed[0]!.alternative as "report-first" | "reconcile-first"
    const caller = foundSession(this.sessions, "b.caller", "b").id
    const service = this.installed.a.service
    const t2 = outcomeItem(this.metadata, "t2")
    const landed = await peerNoticeLanded(this.home("b"), t2, service, close.holder, "stopped", left("t2's report landing at B"))
    const input = async (source: Source) => {
      const native = await nativePeerInput(source, landed.id)
      const text = typeof native.text === "string" ? native.text : ""
      const exact = order === "report-first"
        ? close.report.some((cue) => matchesFixtureInput(text, cue))
        : close.report.some((cue) => matchesHistoryInput(text, cue, InterlinkText.peer.history.earlier))
      requireFact(native.session === caller && native.type === "synthetic" && native.channel === "interlink-peer" &&
        native.attested.service === service && native.attested.session === close.holder && native.relation.kind === "notice" &&
        native.relation.task === t2 && exact,
        `FINDING: NH12 (f) ${order}, but A's t2 report is not B's caller's exact ${order === "report-first" ? "active" : "passive"} input`)
      return { id: native.id, session: native.session, type: native.type, text }
    }
    const report = await input(this.home("b"))
    this.#replay("b", `NH12 (f) ${order} t2 report`, report, input)
    await idle(this.home("b"), caller)
    left("B's caller idle after t2's report")
    this.facts["nh12f.order"] = order
    close.landed = { id: report.id, text: report.text }
    close.settled = true
    await writeNew(path.join(this.homes.run.privateDir, "nh12f-t2-report.json"), { order, report: landed.id, caller, holder: close.holder })
  }

  #pending(side: Side, cue: string) {
    const selected = this.#replies.filter((reply) => reply.side === side && reply.cue === cue && !reply.consumed)
    requireFact(selected.length <= 1, "Multiple planned responders match the same input")
    return selected[0]
  }

  #bind(side: Side, args: ReturnType<typeof resolvePlanArgs>) {
    if (typeof args.prompt !== "string") return
    if (args.kind === "return") {
      const source = [...this.calls.entries()].find(([name]) => this.metadata[name]?.id === args.task)?.[1]
      requireFact(source, "Return names no recorded actual initial call")
      const reply = this.#pending(source.side, args.prompt)
      if (reply) reply.recipient = source.result.session
      return reply
    }
    const other = side === "a" ? "b" : "a"
    const target = args.service === this.installed[other].service ? other : side
    const reply = this.#pending(target, args.prompt)
    if (reply && typeof args.sessionID === "string") reply.recipient = args.sessionID
    return reply
  }

  async settle(side: Side, id: string) {
    for (const reply of this.#replies.filter((value) => value.side === side && value.recipient === id && !value.consumed)) {
      await seen(this.model, reply.label)
      if (reply.call)
        this.#record(side, reply.call.name, await settleTool(this.home(side), id, this.model, reply.label, reply.call.tool), reply.call.tool)
      reply.consumed = true
    }
    await idle(this.home(side), id)
  }

  async call(side: Side, id: string, tool: Tool, args: ReturnType<typeof resolvePlanArgs>, remoteField?: boolean) {
    const label = this.#label()
    const reply = this.#bind(side, args)
    const start = typeof args.target_project === "string" && typeof args.service === "string"
    const title = start ? this.#label() : undefined
    if (title) {
      requireFact(side === "a" && reply?.side === "b" && !reply.call, "Only the real B start's title is commissioned")
      // A strict plan's start title carries the reply's exact peer input, not just its trailing text.
      const input = reply?.input
      const cue: Intent["cue"] = input?.role === "fixture-input" ? { ...input, role: "title" } : { role: "title", text: reply!.cue }
      this.model.enqueue("b", { label: title, cue, reply: { text: "Fixture H start title" } })
    }
    const cancelRetry: CancelText | undefined = typeof args.cancel === "string"
      ? cancelTexts(args.cancel, this.home("b").name)
      : undefined
    const strict = strictCue(this.caseID)
    armTool(this.model, side, label, { role: strict ? "fixture-input" : "user", text: label },
      { tool, args }, { cancelRetry, remoteField })
    await prompt(this.home(side), id, label)
    const result = cancelRetry ? await this.settleCancel(id, label, side, cancelRetry)
      : await settleTool(this.home(side), id, this.model, label, tool)
    if (reply?.unhold) await seen(this.model, reply.label)
    if (title && reply) {
      const meta = result.state === "completed" && object(result.metadata)
      requireFact(meta && typeof meta.id === "string" && reply.text, "Native start success or its planned reply is missing")
      await seen(this.model, title)
      await seen(this.model, reply.label)
      const created = await nativePeerRecipient(this.home("b"), meta.id, this.installed.a.service)
      await this.settle("b", created)
      // The start's actual creation, project and first turn gate this call: each is re-run unchanged on B's stopped
      // file before scoring (§28), not left a live-only success.
      const item = meta.id
      const sender = this.installed.a.service
      const text = reply.text
      const creation = (source: Source) => peerStartCreated(source, item, sender)
      const live = await creation(this.home("b"))
      requireFact(live.recipient === created, "The started session is not the one holding A's attested start")
      this.#replay("b", `start ${item} creation`, live, creation)
      // A plan with no B holder (R1H2 done) binds the created session to B's own prepared project instead: the live
      // anchors (the linked setup's sessions) must still be there stopped; a later session in the project may join them.
      const holder = this.sessions.get("b.holder")?.side === "b" ? foundSession(this.sessions, "b.holder", "b").id : undefined
      const anchors = holder === undefined ? (await startedInHomeProject(this.home("b"), created)).anchors : undefined
      const project = async (source: Source) => {
        if (holder !== undefined) return startedInProject(source, holder, created)
        const found = await startedInHomeProject(source, created)
        requireFact(anchors!.every((id) => found.anchors.includes(id)), "The start's project anchors are not all held stopped")
        return { project: found.project, directory: found.directory }
      }
      this.#replay("b", `start ${item} project`, await project(this.home("b")), project)
      const turn = (source: Source) => firstTurn(source, created, "Fixture H start title", text)
      this.#replay("b", `start ${item} first turn`, await turn(this.home("b")), turn)
      reply.recipient = created
      reply.consumed = true
      this.#startRecipient = created
    }
    return { label, result }
  }

  private async settleCancel(id: string, label: string, side: Side, expected: CancelText) {
    const { shape, result } = await cancelContinuation(this.home(side), id, this.model, label, expected, (shape) => {
      this.facts["cancel.shape"] = shape
      if (this.caseID === "K-H-RETRY")
        requireFact(shape === "pending" && this.#guards.has("guard"), "Expected the exact pending cancel reply while the registry guard is held")
      if (this.caseID === "K-H-RETRY control")
        requireFact(shape === "inline" && !this.#guards.size, "Expected the free-guard inline cancel control")
    })
    requireFact(!this.#cancel, "This plan permits only one native cancellation proof")
    this.#cancel = { side, caller: id, label, expected, shape, result }
    // The held-guard plan now executes its real release step. Other cases keep the original inline/pending behaviour.
    if (this.caseID !== "K-H-RETRY") await this.cancelNotice(cancelRetryWindow)
    return result
  }

  private async cancelNotice(within: number) {
    const proof = this.#cancel
    requireFact(proof, "The notice is not tied to a recorded actual native cancel")
    if (this.#cancelNotice !== undefined) return this.#cancelNotice
    requireFact(!this.#guards.size, "The retry notice must be observed after releasing the real registry guard")
    const { side, caller, label, expected, shape, result } = proof
    const { item, notice } = await settleCancelOutcome(this.home(side), caller, this.model, label, expected, shape, result.message, within)
    this.#cancelOutcomeItem = item
    this.facts["cancel.notice.seq"] = notice.seq
    this.facts["cancel.notice.at"] = notice.time
    return this.#cancelNotice = { id: notice.id, text: notice.text }
  }

  private passiveMatcher(id: string) {
    // This one real retry is bounded below 90 seconds, so the native rounded minute count is exactly one.
    const [before, after, ...extra] = InterlinkText.peer.outcome.delivered(id, this.home("b").name, 0, 0).split(InterlinkText.localTime(0))
    requireFact(before && after && !extra.length, "Unknown exact passive delivery notice format")
    return (text: string) => matchesNotice(text, { task: id, before, after })
  }

  private retirementIntent(side: Side, recipient: string, task: string, text: string, reply: string): RetirementNotice {
    const [before, after, ...extra] = text.split(InterlinkText.localTime(0))
    requireFact(before && after && !extra.length, "Unknown exact native relationship-ended notice format")
    const cue = { role: "notice" as const, task, before, after }
    const label = this.#label()
    return { side, label, recipient, cue, reply }
  }

  private armRetirementNotices(...intents: readonly RetirementNotice[]) {
    requireFact(intents.length === 1 || (intents.length === 2 && intents[0].side === intents[1].side &&
      intents[0].recipient === intents[1].recipient && intents[0].cue.task !== intents[1].cue.task && intents[0].reply === intents[1].reply),
      "Only a real pair of notices to the same fixture recipient may share a response")
    for (const intent of intents) {
      const other = intents.find((candidate) => candidate !== intent)
      const { side, label, cue, reply } = intent
      this.model.enqueue(side, { label, cue: other ? { ...cue, paired: { label: other.label, cue: other.cue } } : cue, reply: { text: reply } })
      this.#retirementNotices.push(intent)
    }
  }

  private expectRetirementNotice(side: Side, recipient: string, task: string, text: string, reply: string) {
    this.armRetirementNotices(this.retirementIntent(side, recipient, task, text, reply))
  }

  private async settleRetirementNotices(side: Side, within = 20_000) {
    const home = this.home(side)
    for (const item of this.#retirementNotices.filter((notice) => notice.side === side)) {
      await seen(this.model, item.label, within)
      await idle(home, item.recipient)
      const select = (source: Source) =>
        nativeNoticeReceipt(source, item.recipient, item.cue.task, (text) => matchesNotice(text, item.cue), item.reply)
      const notice = await select(home)
      this.#replay(side, `retirement notice ${item.label}`, notice, select)
      await writeNew(path.join(this.homes.run.privateDir, `notice-proof-${item.label}.json`), { ...notice, side })
    }
    this.#retirementNotices = this.#retirementNotices.filter((notice) => notice.side !== side)
  }

  private armR1m1Notices(holder: string) {
    const task = outcomeItem(this.metadata, "t")
    const back = outcomeItem(this.metadata, "back")
    requireFact(!this.#returnExpiry && !this.#reconcile && this.metadata.back.kind === "return" &&
      this.metadata.back.delivery === "owed" && this.facts["b.off"] === true,
      "Expected B's actual owed return after its issued listener closed")
    const blankTime = InterlinkText.localTime(0)
    const a = this.home("a").name
    const b = this.home("b").name
    const expiry = InterlinkText.peer.outcome.expired({ id: back, kind: "return", task, expires_at: 0,
      first_sent_at: null, admission: null }, a, false, 0)
    const pending = this.#returnExpiry = this.retirementIntent("b", holder, back, expiry, "Fixture return expiry read")
    this.model.enqueue("b", { label: pending.label, cue: pending.cue, reply: { text: pending.reply } })
    const [first, middle, last, ...extra] = InterlinkText.peer.reconciled(b, 0, [InterlinkText.peer.reconcile.returnNotDelivered(task, b, 0)]).split(blankTime)
    requireFact(first && middle && last && !extra.length, "Unexpected exact native reconcile notification layout")
    const proof = this.#reconcile = { label: this.#label(), spans: [first, middle, last], reply: "Fixture reconcile return read" }
    this.model.enqueue("a", { label: proof.label, cue: { role: "reconcile-return", spans: proof.spans }, reply: { text: proof.reply } })
  }

  private async armTaskClose() {
    // S75: B's own report after the user's Stop. K-CTL-6: the re-upgraded K's backstop writes the one missing report.
    requireFact(!this.#taskClose && (this.caseID === s75 || this.caseID === ctl6), "Only S75 and K-CTL-6 commission the peer Stop report")
    const task = outcomeItem(this.metadata, "t")
    const holder = foundSession(this.sessions, "b.h", "b").id
    // The report is built on B's cold recovery, before its project Location is loaded: native attestation omits
    // the project label and the receiving service prints this actual persisted project ID, not the directory name.
    const project = await fixtureProjectID(this.home("b"), holder)
    const proof: TaskCloseProof = {
      label: this.#label(),
      cue: { role: "fixture-input", text: InterlinkText.peer.closed(task, this.home("b").name, "stopped"),
        peer: { kind: "notice", from: this.fixtureSender("b.h", "b", true, project), task, clockLabel: this.home("b").name } },
      task, caller: foundSession(this.sessions, "a.caller", "a").id, holder,
      reply: "Fixture S75 close read",
      ...(this.caseID === ctl6 ? { reconcile: this.ctl6ReconcileCue(task) } : {}),
    }
    this.#taskClose = proof
    // K-CTL-6: two designed orders wake A's caller, each with its own exact input (K's relay 4ee5dcd §4); one is answered.
    const cue: Intent["cue"] = proof.reconcile
      ? { role: "either", options: [{ name: "report-first", cue: proof.cue }, { name: "reconcile-first", cue: proof.reconcile }] }
      : proof.cue
    this.model.enqueue("a", { label: proof.label, cue, reply: { text: proof.reply } })
  }

  /** A's reconcile page for T after B's new contact: "Reconciled with B (it answered at …)." / "Task T was stopped there at …." */
  private ctl6ReconcileCue(task: string): Extract<Intent["cue"], { role: "reconcile-return" }> {
    const blankTime = InterlinkText.localTime(0)
    const b = this.home("b").name
    const [first, middle, last, ...extra] = InterlinkText.peer.reconciled(b, 0, [InterlinkText.peer.reconcile.closed(task, "stopped", 0)])
      .split(blankTime)
    requireFact(first && middle && last && !extra.length, "Unexpected exact native reconcile page layout")
    return { role: "reconcile-return", spans: [first, middle, last] }
  }

  private async settleTaskClose() {
    const proof = this.#taskClose
    requireFact(proof && !proof.item, "Expected the one separate peer Stop notice")
    // K-CTL-6's report is written in B's boot and sent once B links: allow that boot, not only S75's release.
    const observed = await seen(this.model, proof.label, this.caseID === ctl6 ? 60_000 : undefined)
    await idle(this.home("a"), proof.caller)
    const service = this.installed.b.service
    const reconcileFirst = this.caseID === ctl6 && observed.alternative === "reconcile-first"
    requireFact(this.caseID !== ctl6 || observed.alternative === "report-first" || reconcileFirst,
      "K-CTL-6's waking input matched neither designed order")
    if (this.caseID === ctl6) {
      proof.order = reconcileFirst ? "reconcile-first" : "report-first"
      this.facts["ctl6.order"] = proof.order
    }
    // Report first: B's attested report woke the caller. Reconcile first: A's own reconcile page did, for the same task.
    const select = (source: Source) => reconcileFirst
      ? nativeNoticeReceipt(source, proof.caller, proof.task, (text) => matchesReconcileReturn(text, proof.reconcile!.spans), proof.reply)
      : nativeNoticeReceipt(source, proof.caller, proof.task, (text) => matchesFixtureInput(text, proof.cue), proof.reply,
        { service, session: proof.holder })
    const notice = await select(this.home("a"))
    proof.receipt = notice
    if (reconcileFirst) {
      // The report then lands passive, about an earlier state: wait for K's row and native's input under the report's
      // own ID (a labelled live wait input; the stopped join and K's verdict score it). Its history label, in native's
      // own text, is what marks it passive (`peer/receive.ts:1362-1373`); it wakes nothing, so no model request follows.
      const report = await peerNoticeLanded(this.home("a"), proof.task, service, proof.holder, "stopped")
      // The passive report itself, by its ID, wherever native holds it: the caller's synthetic peer input from B's
      // holder for T, its label line carrying the earlier-state phrase and otherwise exactly the report's cue. Re-run
      // unchanged on the stopped file; its location (inbox or history) is not compared.
      const passive = async (source: Source) => {
        const input = await nativePeerInput(source, report.id)
        requireFact(input.session === proof.caller && input.type === "synthetic" && input.channel === "interlink-peer" &&
          input.attested.service === service && input.attested.session === proof.holder && input.relation.kind === "notice" &&
          input.relation.task === proof.task && typeof input.text === "string" &&
          matchesHistoryInput(input.text, proof.cue, InterlinkText.peer.history.earlier),
          "FINDING: reconcile first, but B's later report is not the caller's exact passive input about an earlier state")
        return { id: input.id, session: input.session, type: input.type, text: input.text }
      }
      this.#replay("a", "K-CTL-6 reconcile-first passive report", await passive(this.home("a")), passive)
      proof.report = report
      proof.item = report.id
      await idle(this.home("a"), proof.caller)
    } else proof.item = notice.id
    // S75 re-runs this receipt in its timing proof; K-CTL-6's is a gate of its own.
    if (this.caseID === ctl6) this.#replay("a", `K-CTL-6 ${proof.order} waking notice and reply`, notice, select)
    if (this.caseID === s75) {
      const clock = this.#s75Clock
      requireFact(clock && !clock.end, "S75's A beacon must precede the release and close once after the reply")
      clock.end = await this.running("a").carrier.clockBeacon()
    }
    await writeNew(path.join(this.homes.run.privateDir, `${this.caseID === s75 ? "s75" : "ctl6"}-native-close-notice.json`),
      { notice, task: proof.task, caller: proof.caller })
  }

  private async beginFixtureStop(recipient: string) {
    const boot = this.running("b")
    const held = this.#pending("b", "Fixture S75 task")
    requireFact(this.caseID === s75 && !this.#fixtureStop && this.#taskClose?.holder === recipient &&
      held?.recipient === recipient && held.unhold && this.#armCursors.has("b:k.report.before-write:kill"),
      "Only S75's exact owned held turn may be interrupted")
    await seen(this.model, held.label)
    await liveIncarnation(this.homes, boot.child)
    this.#fixtureStop = { boot, held, requestedAt: Date.now(), answer: stopFixtureTurn(this.home("b"), recipient).then(
      (value) => ({ value }), (error: unknown) => ({ error }),
    ) }
  }

  private async retireB(as: string) {
    const smoke = this.caseID === "K-H-SMOKE"
    const h2d = isH2d(this.caseID) && this.caseID !== "K-FI-H2d control"
    const grace = this.caseID === knownEnd
    // K's downgrade plans retire B while A runs, except R1H2 done, whose A is stopped first.
    const downgrade = downgradeFamily(this.caseID)
    const done = this.caseID === "K-FI-R1H2 done"
    requireFact((smoke || h2d || grace || downgrade) && !this.boots.has("b") && !this.#preK.has("b") &&
      this.boots.has("a") === (h2d || (downgrade && !done)), "Unexpected fixture side running at this retirement")
    if (h2d) await this.beginQuietWindow()
    const { home, grant, service } = this.installed.b
    if (downgrade) await this.armDowngradeNotices()
    const a = this.boots.get("a")?.child
    const before = a && await liveIncarnation(this.homes, a)
    if (h2d || grace) {
      const caller = foundSession(this.sessions, "a.caller", "a").id
      const t = outcomeItem(this.metadata, "t")
      // The known-grace A boots after B is already retired: its current labels have no live B entry.
      const peer = grace ? service : home.name
      const closed = InterlinkText.peer.outcome.ended({ id: t, kind: "task", task: null }, peer, 0, true, "other")
      if (grace) {
        const u = outcomeItem(this.metadata, "u")
        requireFact(this.snapshots["a.before"]?.outbox.some((row) => row.id === u && row.delivery === "owed"),
          "Known grace requires the stopped snapshot's exact owed message")
        const reply = "Fixture H restart closure read"
        const message = InterlinkText.peer.outcome.ended({ id: u, kind: "message", task: null }, peer, 0, false, "other")
        this.armRetirementNotices(this.retirementIntent("a", caller, t, closed, reply), this.retirementIntent("a", caller, u, message, reply))
      } else this.expectRetirementNotice("a", caller, t, closed, "Fixture H task closure read")
    }
    const retired = await peerHelper(this.homes, home, "retire", { fixtureAncestry: process.platform === "win32", grant })
    requireFact(retired.code === 0 && retired.result?.type === "retired" && retired.result.homeGrantID === grant && retired.result.serviceID === service,
      "Wrong stopped helper result for planned retirement")
    this.facts[`${as}.result`] = retired.result.type
    if (smoke) {
      requireFact(this.#startRecipient, "Retirement needs the actual started holder")
      for (const [name, recipient] of [["start", this.#startRecipient], ["busy", foundSession(this.sessions, "b.queue", "b").id]] as const) {
        const task = outcomeItem(this.metadata, name)
        this.expectRetirementNotice("b", recipient, task, InterlinkText.notice.endedBy(task, this.installed.a.service, 0, "other"), `Fixture H ${name} closure read`)
      }
    } else if (h2d && this.caseID !== "K-FI-H2d held") {
      const t = outcomeItem(this.metadata, "t")
      this.expectRetirementNotice("b", foundSession(this.sessions, "b.h", "b").id, t,
        InterlinkText.notice.endedBy(t, this.installed.a.service, 0, "other"), "Fixture H holder closure read")
    }
    // A downgrade plan's A notice (R1H2) comes from A's own minute check; it is answered before A's final stop.
    if (a && before && !downgrade) {
      // Complete the independently triggered native reply before a status prompt can co-promote it.
      await this.settleRetirementNotices("a", 60_000)
      const after = await liveIncarnation(this.homes, a)
      requireFact(before.pid === after.pid && before.born === after.born, "H2d changed A's incarnation over retirement")
      await writeNew(path.join(this.homes.run.privateDir, "h2d-retirement-witness.json"), { before, after, revokedAt: retired.result.revokedAt })
    }
  }

  /**
   * The native notices B's retirement leads to in K's downgrade plans (K 3.8's sweep), armed before the helper runs.
   * R1H2 and its hazard: A, running, ends its open start `s` (`peer/dispatch.ts` endItems) and tells its caller; the
   * text's `exposed` part follows that row's delivery, read once as a labelled live input. NH4 (p): A's accepted
   * message is final and B's withdrawn message tells no one, so nothing is armed. R1H2 done: B's next K-aware boot
   * cancels the start's holder task with the end's notice (`peer/life.ts` sweep), as in the smoke's retirement.
   */
  private async armDowngradeNotices() {
    if (this.caseID === "K-FI-NH4 (p)") return
    const s = outcomeItem(this.metadata, "s")
    if (this.caseID === "K-FI-R1H2 done") {
      const stopped = offline(await this.homes.offlineDatabase(this.home("b")))
      const holder = stopped.peerRows.find((row) => row.id === s && row.peer_service === this.installed.a.service && row.created)
      requireFact(holder && /^ses_[A-Za-z0-9_-]+$/.test(holder.recipient_session) && holder.state === "open",
        "R1H2 done needs the start's exact open holder at stopped B")
      this.expectRetirementNotice("b", holder.recipient_session, s, InterlinkText.notice.endedBy(s, this.installed.a.service, 0, "other"),
        "Fixture R1H2 holder closure read")
      return
    }
    requireFact(this.caseID === "K-FI-R1H2" || this.caseID === r1h2Hazard, "Unexpected downgrade retirement")
    // The actual B reservation for `s`, from B's stopped crash snapshot (`b.before`), bound to A and the exact item.
    const reserved = this.reservedB()
    // A labelled live wait input: A's attempt at `s` must have resolved (no claim in flight) before the text's exposed
    // part is chosen, or the end sweep, which skips in-flight rows, can later decide it differently. Scores nothing.
    const row = await until(async () => {
      const value = await outboxDelivery(this.home("a"), s)
      return value.in_flight === null ? value : undefined
    }, 30_000, "A's attempt at the start resolved, no claim in flight")
    requireFact(row.kind === "start" && (row.delivery === "owed" || row.delivery === "uncertain" || row.delivery === "accepted"),
      "R1H2 needs A's open start before B's retirement")
    this.facts["a.s.delivery.at-retirement"] = row.delivery
    await writeNew(path.join(this.homes.run.privateDir, "r1h2-a-start-before-retirement.json"), {
      scope: "Labelled live wait input: selects the exact notice text to answer; the verdict reads stopped rows",
      row, reserved,
    })
    const caller = foundSession(this.sessions, "a.caller", "a").id
    const closed = InterlinkText.peer.outcome.ended({ id: s, kind: row.kind, task: null }, this.home("b").name, 0,
      row.delivery !== "owed", "other")
    this.expectRetirementNotice("a", caller, s, closed, "Fixture R1H2 closure read")
  }

  private reservedB() {
    return stoppedReservation(this.snapshots["b.before"], outcomeItem(this.metadata, "s"), this.installed.a.service)
  }

  private async proveResumedStart() {
    const start = this.#resumedStart
    requireFact(start?.reply.recipient && start.reply.text && !start.reply.consumed, "Missing the commissioned B start's first turn")
    const home = this.home("b")
    const item = outcomeItem(this.metadata, "s")
    const actual = await nativePeerRecipient(home, item, this.installed.a.service)
    requireFact(actual === start.reply.recipient, "The native first input was not in the exact stopped reservation's session")
    await seen(this.model, start.title)
    await this.settle("b", actual)
    await startedInProject(home, foundSession(this.sessions, "b.r", "b").id, actual)
    await firstTurn(home, actual, "Fixture H start title", start.reply.text)
    await writeNew(path.join(this.homes.run.privateDir, "s72-native-start.json"), { recipient: actual, item, sender: this.installed.a.service })
    this.#resumedStart = undefined
  }

  private async retireCrashPlanA(as: string) {
    const fenced = this.caseID === "K-FI-S72 fenced"
    requireFact(receiverCrashCut(this.caseID) && this.caseID !== s72Control && as === "retirement" &&
      !this.boots.has("a") && this.boots.has("b") === fenced && !Object.hasOwn(this.facts, `${as}.result`),
      "Unexpected running side at the commissioned A retirement")
    if (!fenced) this.reservedB()
    const { home, grant, service } = this.installed.a
    const result = await peerHelper(this.homes, home, "retire", { fixtureAncestry: process.platform === "win32", grant })
    requireFact(result.code === 0 && result.result?.type === "retired" && result.result.homeGrantID === grant && result.result.serviceID === service,
      "Wrong stopped helper result for A's retirement")
    this.facts[`${as}.result`] = result.result.type
    await writeNew(path.join(this.homes.run.privateDir, "crash-plan-retirement.json"), { service, grant, revokedAt: result.result.revokedAt })
  }

  /**
   * K's slice-8 retirements: N's stopped helper on the exact stopped home, by its own grant. S83 retires A with B
   * stopped too (unreachable); NH12 (c) and BARRIER retire B while A runs. BARRIER's commit side runs its helper once
   * while A's decision is held at `k.tx.before-commit` (K: it must answer busy), and once more while A is held at
   * `il.admit.after-enqueue`, which A reaches only after that decision's commit (K: it must retire B).
   */
  private async slice8Helper(side: Side, step: Extract<Step, { step: "helper" }>) {
    const retiring: Pair = this.caseID === s83 ? "a" : "b"
    requireFact(step.action === "retire" && side === retiring && !this.boots.has(side) && !this.#preK.has(side) &&
      !Object.hasOwn(this.facts, `${step.as}.result`) && (this.caseID === s83 ? !this.boots.has("b") : this.boots.has("a")),
      "Unexpected home, action or running side at a slice-8 retirement")
    requireFact(!step.background && !step.when, "Slice-8 helpers are single synchronous tries")
    const held = this.#held.get("a")?.name
    if (this.caseID === barrierCommitCase)
      requireFact(step.as === "helper" ? held === "k.tx.before-commit"
        : step.as === "helper.retried" && held === "il.admit.after-enqueue" && typeof this.facts["helper.result"] === "string",
        "BARRIER's commit side tries its helper under A's held decision, then once more held after its admission")
    else requireFact(!held, "Only BARRIER's commit side runs a helper while A is held")
    if (this.caseID === nh12c) {
      // A's open-relationship check reads the store every 5 s and can tell its holder as soon as the helper publishes;
      // K's reply step follows the helper, so that exact planned reply is armed first and the step then finds it armed.
      const steps = plans[nh12c].steps
      const reply = steps[steps.findIndex((planned) => planned.step === "helper") + 1]
      requireFact(reply?.step === "reply" && reply.home === "a" && reply.to === "was cancelled" && !this.#preArmed,
        "NH12 (c)'s cancel reply must directly follow its retirement")
      this.reply("a", reply)
      this.#preArmed = reply
    }
    const { home, grant } = this.installed[retiring]
    // BARRIER's commit side reads N's exact busy refusal, so its helpers take the ordinary CLI on both OSes, whose
    // stderr is that refusal alone (retirement never walks the vault's ancestors, so the ordinary lane serves it on
    // Windows: N's mapping, Principal msg0031). The other slice-8 retirements keep their reviewed route.
    const ancestry = process.platform === "win32" && this.caseID !== barrierCommitCase
    const started = fixtureClock()
    const result = await peerHelper(this.homes, home, "retire", { fixtureAncestry: ancestry, grant })
    await this.recordSlice8Retirement(retiring, step.as, result, { started, returned: fixtureClock() })
  }

  private async recordSlice8Retirement(side: Pair, as: string, result: HelperRun,
      span: { readonly started: ClockStamp; readonly returned: ClockStamp }) {
    const { grant, service } = this.installed[side]
    // K's two helper answers: retired by this grant, or N's exact registry-busy refusal (BARRIER's commit side's first
    // helper only, on the ordinary CLI: `registryBusyRefusal`). Anything else is a wrong result.
    const busy = this.caseID === barrierCommitCase && as === "helper" && registryBusyRefusal(result)
    const retired = result.code === 0 && result.result?.type === "retired" && result.result.homeGrantID === grant &&
      result.result.serviceID === service
    requireFact(busy || retired, `Wrong stopped helper result for ${as}`)
    this.facts[`${as}.result`] = busy ? "busy" : "retired"
    await writeNew(path.join(this.homes.run.privateDir, `retirement-${as}.json`), {
      side, service, grant, code: result.code, result: result.result ?? null, ...(busy ? { refusal: registryBusyText } : {}),
      ...span,
    })
  }


  /**
   * BARRIER, from stopped records. Both sides: B's exposed T is the decision A's cut held or interrupted (A is idle
   * when the cut is armed, and T is the only task it decides after). Commit side: each helper ran to its exit while A
   * was held (`slice8Helper`), so its one nonblocking try at the registry lock (`network/store.ts:1186-1191`; A's held
   * validity snapshot holds it, `store.ts:1767-1774`) is bound to that hold; K's verdict scores the two answers.
   * Interrupt side: B has no retry step (K's plan), so stopped B must show its one attempt at T; another is a finding.
   */
  private async proveBarrier() {
    const t = outcomeItem(this.metadata, "t")
    const commit = this.caseID === barrierCommitCase
    const stoppedB = offline(await this.homes.offlineDatabase(this.installed.b.home))
    const atA = this.snapshots.a
    requireFact(atA, "BARRIER needs A's stopped snapshot")
    const tasks = stoppedB.outbox.filter((row) => row.kind === "task")
    const sent = tasks.filter((row) => row.id === t)
    const warm = commit ? undefined : outcomeItem(this.metadata, "warm")
    requireFact(sent.length === 1 && tasks.length === (commit ? 1 : 2) && (commit || tasks.some((row) => row.id === warm)),
      "BARRIER: stopped B's exposed tasks are not exactly the plan's")
    requireFact(atA.receipts.every((row) => row.id === t || row.id === warm) && (!commit || atA.receipts.some((row) => row.id === t)),
      "BARRIER: stopped A decided something other than B's planned tasks")
    await writeNew(path.join(this.homes.run.privateDir, "barrier-evidence.json"), {
      t, warm: warm ?? null,
      b: tasks.map((row) => ({ id: row.id, attempts: row.attempts, delivery: row.delivery })),
      a: atA.receipts.map((row) => ({ id: row.id, decision: row.decision })),
      facts: Object.fromEntries(Object.entries(this.facts).filter(([name]) => name.startsWith("helper"))),
    })
    if (!commit)
      requireFact(sent[0]!.attempts === 1, `FINDING: B, with no retry step, attempted T ${sent[0]!.attempts} times before it stopped`)
  }

  /** NH12 (f): the user's Stop on A's held busy turn (native `captureStop` closes the task that session holds). */
  private async stopHeldTurn(side: Side, recipient: string) {
    const held = this.#pending(side, "Fixture busy")
    requireFact(this.caseID === nh12f && side === "a" && held?.recipient === recipient && held.unhold && !held.consumed,
      "Only NH12 (f)'s held busy turn on A receives the native Stop")
    await seen(this.model, held.label)
    const requestedAt = Date.now()
    const answer = await stopFixtureTurn(this.home(side), recipient)
    requireFact(answer.result === "interrupted", "NH12 (f)'s native Stop must answer interrupted while the turn is held")
    const unanswered = !this.model.responses().some((response) => response.label === held.label)
    requireFact(unanswered, "NH12 (f)'s held model request was answered before the native Stop")
    held.unhold()
    held.consumed = true
    await idle(this.home(side), recipient)
    await writeNew(path.join(this.homes.run.privateDir, "nh12f-native-stop.json"), { recipient, requestedAt, unanswered, ...answer })
  }

  /** BARRIER's interrupt side: the armed interruption fired at A's decision; nothing is held to release. */
  private async reachedInterrupt(side: Side, cut: string) {
    const cursor = this.#armCursors.get(`${side}:${cut}:interrupt`)
    requireFact(this.caseID === barrierInterruptCase && side === "a" && cut === "k.tx.before-commit" && cursor !== undefined &&
      !this.#held.has(side) && !Object.hasOwn(this.facts, `${cut}.interrupted`), "Only BARRIER's interrupt side waits for its armed interruption")
    const event = await this.running(side).carrier.cut(cut, cursor, "interrupt")
    this.facts[`${cut}.interrupted`] = true
    await writeNew(path.join(this.homes.run.privateDir, "barrier-interrupt.json"), { cut: event })
  }

  /**
   * K's slice-8 plans answer each home's notices and late inputs with plain replies (their verdicts read stopped rows).
   * Each names the session that receives it, so a status poll on that session first waits for it: a poll prompt
   * promoted into the same turn as the input would take its answer.
   */
  private slice8Recipient(side: Side, to: string) {
    if (this.caseID === s83) return side === "a" && to === "is closed here" ? "a.caller" : side === "b" && to === "was cancelled" ? "b.holder" : undefined
    if (this.caseID === nh12f) return side === "a" && to === "Fixture late" ? "a.h1" : side === "b" && nh12fPair.includes(to as never) ? "b.caller" : undefined
    return side === "a" && to === "was cancelled" ? "a.holder" : undefined
  }

  /** Each planned input is seen, and its recipient idle, inside what is left of the step's one budget (`settleWithin`). */
  private async settleSlice8Inputs(side: Side, session: string | undefined, left: (what: string) => number) {
    const replies = this.#replies.filter((reply) => reply.side === side && !reply.consumed && !reply.unhold && !reply.call &&
      this.slice8Recipient(side, reply.cue) !== undefined && (session === undefined || this.slice8Recipient(side, reply.cue) === session))
    await settleWithin(replies, left, async (reply, within) => {
      await seen(this.model, reply.label, within)
      reply.consumed = true
    }, async () => {
      for (const name of new Set(replies.map((reply) => this.slice8Recipient(side, reply.cue)!)))
        await idle(this.home(side), foundSession(this.sessions, name, side).id)
    })
    // NH12 (f): t2's report lands before B's first poll on its caller, so it never arrives across a poll's turn.
    if (this.caseID === nh12f && side === "b" && session === "b.caller" && this.#nh12fClose && !this.#nh12fClose.settled)
      await this.settleNh12fReport(left)
  }

  private async retireWaitingA(as: string) {
    const variant = waitingCase(this.caseID)
    requireFact((variant === "end" || variant === "control") && as === "retirement" && !this.boots.has("a") &&
      this.#stopped.has("a") && !Object.hasOwn(this.facts, `${as}.result`) && this.metadata.m?.delivery === "accepted",
      "Waiting retirement needs the stopped original A and its actual accepted message to live B")
    await this.beginQuietWindow("b")
    const { home, grant, service } = this.installed.a
    const result = await peerHelper(this.homes, home, "retire", { fixtureAncestry: process.platform === "win32", grant })
    requireFact(result.code === 0 && result.result?.type === "retired" && result.result.homeGrantID === grant && result.result.serviceID === service,
      "Waiting retirement did not revoke the exact stopped A grant")
    this.facts[`${as}.result`] = result.result.type
    await writeNew(path.join(this.homes.run.privateDir, "waiting-retirement.json"), { service, grant, revokedAt: result.result.revokedAt })
  }

  private async waitingAddress(step: Extract<Step, { step: "conflict" }>) {
    const publisher = this.#stopped.get("a")
    const prior = this.#waitingConflict
    const top = step.action === "equivocate" && step.as === "held" && !prior
    const restore = step.action === "resolve" && step.as === "valid" && prior?.publisher === publisher &&
      this.#quietWindow?.mark?.as === "resolved" && meets({ scopes: "held" }, this.status["b.held.again"] ?? "")
    requireFact(waitingCase(this.caseID) === "restored" && step.home === "a" && publisher && !this.boots.has("a") &&
      !Object.hasOwn(this.facts, `${step.as}.at`) && (top || restore),
      "Waiting address write requires the same stopped A and its exact witnessed conflict phase")
    const b = this.running("b").child
    const before = await liveIncarnation(this.homes, b)
    const source = prior?.receipt
    const signed = await signedFixtureAddress(this.homes, publisher, this.installed.a, top ? { step: "conflict-top" } : {
      step: "restore-higher", conflict: { pointer: source!.pointer, revision: source!.issuedVersion, records: source!.after.records },
    }, "FixtureA")
    const after = await liveIncarnation(this.homes, b)
    requireFact(before.pid === after.pid && before.born === after.born && signed.before.admission === signed.after.admission &&
      signed.before.state === (top ? "valid" : "held") && signed.after.state === (top ? "held" : "valid") &&
      Number.isSafeInteger(signed.publishedAt), "Signed address transition changed the intended relation or reader birth")
    if (top) this.#waitingConflict = { publisher, receipt: signed }
    this.facts[`${step.as}.at`] = signed.publishedAt
    await writeNew(path.join(this.homes.run.privateDir, `waiting-${step.as}-address.json`), { before, signed, after, publisher: publisher.birth })
  }

  private async beginQuietWindow(side: Side = "a") {
    const next = windowMarks(this.caseID)[this.#markedWindows]
    requireFact(next && windowPlan(this.caseID, next)?.side === side && (!this.#quietWindow || this.#quietWindow.finish),
      "Expected the next witness on the exact commissioned fixture")
    const boot = this.running(side)
    this.#quietWindow = { side, boot, begin: await boot.carrier.clockBeacon() }
  }

  private async endQuietWindow(as: string) {
    const window = this.#quietWindow
    const mark = window?.mark
    const sleep = window?.sleep
    requireFact(window && mark && sleep && !window.finish && window.boot === this.running(window.side) && as === `${mark.as}.end`,
      "Expected the end of the exact fixture window")
    const end = fixtureClock()
    // Fence in-flight observations on the same child stream. Its elapsed may not be computed from the controller's origin.
    const childEnd = await window.boot.carrier.clockBeacon()
    const carrierEvents = window.boot.carrier.events
    const beforeMark = window.begin === mark.child ? [] : windowCuts(carrierEvents, window.begin, mark.child)
    const events = windowCuts(carrierEvents, mark.child, childEnd)
    requireFact(mark.clock.mono <= sleep.before.mono && sleep.after.mono <= end.mono,
      "Quiet window crosses an unordered controller clock")
    const anchor = elapsed(window.begin, mark.child)
    const storeCutsBeforeClose = [...new Set(carrierEvents.slice(0, window.begin.cursor).flatMap((event) =>
      event.type === "cut" && typeof event.name === "string" && event.name.startsWith("n.store.") ? [event.name] : []))].sort()
    const name = isH2d(this.caseID) ? "h2d-clock-window.json" : `waiting-${mark.as}-clock-window.json`
    await writeNew(path.join(this.homes.run.privateDir, name), {
      case: this.caseID, mark: mark.as,
      source: "Date.now() epoch ms and Bun process-local Number(process.hrtime.bigint() / 1_000_000n) ms; child cutSequence bounds membership",
      birth: window.boot.child.birth,
      controller: { mark: mark.clock, end, elapsed: elapsed(mark.clock, end) },
      child: { begin: window.begin, mark: mark.child, end: childEnd, anchor, elapsed: elapsed(mark.child, childEnd) },
      sleep: { ...sleep, firstElapsed: elapsed(sleep.before, sleep.firstWake), elapsed: elapsed(sleep.before, sleep.after) },
      storeCutsBeforeClose, cuts: [...beforeMark, ...events],
    })
    if (sleep.after.mono - sleep.before.mono < sleep.requested)
      throw new CaseInconclusive("Monotonic wait instrument did not observe the complete commissioned window: inconclusive, rerun")
    if (stepped(anchor))
      throw new CaseInconclusive("The child's wall clock changed between the close/return trigger and the mark: inconclusive, rerun")
    if (mark.as === "armed" && (stepped(elapsed(mark.clock, end)) || stepped(elapsed(mark.child, childEnd))))
      throw new CaseInconclusive("A wall clock stepped during the waiting-only arming window: inconclusive, rerun")
    this.facts[as] = end.at
    this.facts[`${as}.mono`] = end.mono
    this.facts[`${mark.as}.child.end`] = childEnd.at
    this.facts[`${mark.as}.child.end.mono`] = childEnd.mono
    window.finish = { end, child: childEnd, events }
  }

  async execute(step: Step) {
    if (step.step === "elapse") {
      requireFact(Number.isSafeInteger(step.ms) && step.ms >= 1 && step.ms <= 240_000, "Missing finite commissioned plan window")
      // Only the first boot's window observes the in-turn local start; the second boot's is a plain wait below its hold.
      if (this.caseID === s74 && step.ms === 3_000 && !this.#s74Original) await this.s74HoldLocal()
      const window = this.#quietWindow
      if (window?.mark && !window.finish) {
        requireFact(!window.sleep && step.ms === windowPlan(this.caseID, window.mark.as)?.sleep, "Expected the commissioned observation interval")
        const before = fixtureClock()
        await Bun.sleep(step.ms)
        const firstWake = fixtureClock()
        const remaining = step.ms - (firstWake.mono - before.mono)
        if (remaining > 0) await Bun.sleep(remaining)
        window.sleep = { requested: step.ms, before, firstWake, after: fixtureClock() }
        return
      }
      await Bun.sleep(step.ms)
      return
    }
    if (step.step === "store-hold") {
      requireFact(!this.#guards.size && !Object.hasOwn(this.facts, `${step.as}.held.at`), "Registry guard already held or recorded")
      // Check 1's control takes the guard with every home stopped, so B's next attach meets it (`holdRegistryStopped`).
      if (this.caseID === "K-H-CHECK-1 control" && !this.boots.size) {
        requireFact(Object.hasOwn(this.facts, "profile-end.at"), "The control's guard follows the stopped profile end")
        const guard = await holdRegistryStopped(this.homes, this.home("a"), process.platform === "win32", 60_000)
        this.facts[`${step.as}.held.at`] = guard.heldAt
        this.#guards.set(step.as, guard)
        return
      }
      const anchor = this.boots.get("a") ?? this.boots.get("b")
      requireFact(anchor, "Guard hold needs an exact already-started fixture home")
      if (isH2b(this.caseID)) requireFact(!this.boots.has("a") && this.#held.get("b")?.name === "k.branch.after-storage",
        "H2b takes the guard only after the live B attach reached the held storage cut")
      const guard = await holdRegistry(this.homes, anchor.child, process.platform === "win32", 60_000)
      this.facts[`${step.as}.held.at`] = guard.heldAt
      this.#guards.set(step.as, guard)
      return
    }
    if (step.step === "store-release") {
      const guard = this.#guards.get(step.as)
      requireFact(guard, "No matching owned registry hold to release")
      if (this.caseID === "K-H-PASSIVE") {
        const attempt = this.calls.get("note")
        requireFact(attempt?.side === "a" && attempt.result.state === "completed" && this.metadata.note.delivery === "owed",
          "Expected the real pending first delivery result under the held guard")
        const wait = await waitForFirstNoSend(this.home("a"), outcomeItem(this.metadata, "note"), attempt.result)
        await writeNew(path.join(this.homes.run.privateDir, "passive-first-wait-probe.json"), {
          scope: "Live typed fixture read used only to release after the first counted pre-byte outcome; not verdict evidence", ...wait,
        })
      }
      if (this.caseID === h2cCase) await this.h2cFirstAttempt()
      const released = await guard.release()
      this.#guards.delete(step.as)
      this.facts[`${step.as}.released.at`] = released.releasedAt
      await writeNew(path.join(this.homes.run.privateDir, `registry-window-${step.as}.json`), released)
      return
    }
    if (step.step === "fact") {
      requireFact(!this.#failureFact, "At most one failure-count fact may be pending")
      // The declaration precedes the K status poll. Count the exact child's events at its later stop,
      // after the status and real send/refusal prove that the resume result was reached.
      this.#failureFact = failureFact(step.name)
      return
    }
    if (step.step === "clock") {
      if (step.as === `${this.#quietWindow?.mark?.as}.end`) return this.endQuietWindow(step.as)
      const grace = this.caseID === knownEnd && step.as === "a.restart.at" && !this.boots.has("a")
      const release = this.caseID === s75 && step.as === "b.release.at" &&
        this.#held.get("b")?.name === "k.resume.before-gate" && this.calls.has("pre")
      const waiting = !this.boots.has("a") && this.boots.has("b") && (
        (waitingCase(this.caseID) === "end" && step.as === "retiring" && typeof this.facts["armed.reads"] === "number") ||
        ((waitingCase(this.caseID) === "end" || waitingCase(this.caseID) === "control") &&
          step.as === "retired" && this.facts["retirement.result"] === "retired"))
      const slow = this.caseID === s74 && step.as === "linked.at" && this.#s74Starts.size === 2 &&
        typeof this.status["linked.own"] === "string" && meets({ links: "on" }, this.status["linked.own"])
      // S74's release clock: K's branch still held on A's second boot, both held-state probes recorded.
      const branch = this.caseID === s74 && step.as === "release" && this.#held.get("a")?.name === "k.branch.after-prepass" &&
        Object.hasOwn(this.facts, "local.held.exists") && Object.hasOwn(this.facts, "peer.held.exists")
      // H2c's phase clocks: each where the plan puts it, with both homes running and the claim and guard as it has them.
      if (this.caseID === h2cCase) {
        const problem = h2cClockProblem(step.as, {
          running: { a: this.boots.has("a"), b: this.boots.has("b") },
          guard: this.#guards.has("guard"),
          claim: this.#held.get("a")?.name === "k.claim.after-commit",
          recorded: (fact) => Object.hasOwn(this.facts, fact),
          status: (name) => Object.hasOwn(this.status, name),
        })
        requireFact(problem === undefined, `H2c's clock ${step.as} out of place: ${problem}`)
        // The phase's fence on A's carrier stream opens just before its `begin` (`h2cClaims` closes it after `done`).
        if (step.as.endsWith(".begin"))
          this.#h2cFences.set(step.as.startsWith("held") ? "held" : "free", { begin: await this.running("a").carrier.clockBeacon() })
      }
      const exchange = this.caseID === h2cCase
      // NH10: each home's start, just after it, against the owed item's stored period end (K's inconclusive check).
      const started = this.caseID === nh10 && ((step.as === "a.started" && this.boots.has("a") && Boolean(this.#copy)) ||
        (step.as === "copy.started" && this.boots.has("copy") && !this.#copy?.enrolled))
      requireFact((grace || release || waiting || slow || branch || exchange || started) && !Object.hasOwn(this.facts, step.as),
        "Expected only the named fixture clock")
      // S75's stopped timing proof needs A's own wall/monotonic reading before the release; its pair closes after A's reply.
      if (release) {
        requireFact(!this.#s75Clock, "S75 takes one release beacon")
        this.#s75Clock = { begin: await this.running("a").carrier.clockBeacon() }
      }
      const stamp = fixtureClock()
      this.facts[step.as] = stamp.at
      this.facts[`${step.as}.mono`] = stamp.mono
      if (this.caseID === h2cCase && step.as.endsWith(".done")) await this.h2cClaims(step.as.startsWith("held") ? "held" : "free")
      return
    }
    // K's check-1 fixture names its stopped home by `of`, not `home`: dispatch it before the generic home requirement.
    if (step.step === "n-fixture") return this.publishProfileEnd(nFixtureOperand(step))
    // K's copy names its source and target, not one `home`.
    if (step.step === "copy") return this.copyHome(step)
    const side = "home" in step ? selectedSide(step.home) : undefined
    requireFact(side, `Unsupported step in the first selected H proof: ${step.step}`)
    const home = this.home(side)
    // The copy holds its source's sessions under their own IDs, as they were when it was copied.
    const prepared = (name: string) => {
      const found = foundSession(this.sessions, name)
      requireFact(found.side === side || (side === "copy" && this.#copy?.inherited.has(name)), `Missing planned session ${name} on its assigned home`)
      return found.id
    }
    switch (step.step) {
      case "start": {
        // K-CTL-6: B's K-aware boot after the pre-K one writes the one missing report; A's notice is armed first.
        const reupgrade = this.caseID === ctl6 && side === "b" && step.boot === undefined && this.facts["b.prek.stop"] !== undefined
        if (reupgrade) await this.armTaskClose()
        // NH10 exposed: the copy's notices to A's caller, the harness's to answer, armed before the boot that tells them.
        if (this.caseID === nh10Exposed && side === "copy") {
          if (this.#copy?.enrolled) this.armCopiedNotice()
          else this.armExposedExpiries()
        }
        await this.start(side, step.boot, step.as)
        await this.settleRetirementNotices(side)
        if (reupgrade) await this.settleTaskClose()
        return
      }
      case "stop": {
        // The accepted control has an actual B input to answer. Do not truncate that response on teardown.
        if (this.caseID === "K-FI-NH11 (i) control" && side === "b") await this.settle(side, prepared("b.h"))
        if (this.caseID === r1m1Restart && side === "b" && !Object.hasOwn(this.facts, "b.endpoint.after")) {
          const expiry = this.#returnExpiry
          requireFact(expiry, "Expected B's actual return expiry before restart")
          await seen(this.model, expiry.label)
          await idle(home, expiry.recipient)
          const notice = await nativeNotice(home, expiry.recipient, expiry.cue.task, (text) => matchesNotice(text, expiry.cue), expiry.reply)
          await writeNew(path.join(this.homes.run.privateDir, "r1m1-b-expiry.json"), notice)
          this.#returnExpiry = undefined
        }
        if (this.caseID === s72Control && side === "b") await this.proveResumedStart()
        if (side === "copy") await this.settleCopyRestart()
        if (this.caseID === s74 && side === "a" && this.#s74Starts.size) {
          requireFact(this.#s74Proved.size === 2 && this.#wakeRestart, "Both delayed first turns and native restart reply must have been observed")
          await seen(this.model, this.#wakeRestart.label)
          await idle(home, this.#wakeRestart.session)
        }
        if (this.caseID === nh12f && side === "b") await this.bindNh12fPassives()
        return this.stop(side, step.whileHeld)
      }
      case "stop-session": {
        if (this.caseID === nh12f) return this.stopHeldTurn(side, prepared(step.session))
        requireFact(side === "b" && step.session === "b.h", "Native Stop is limited to S75's and K-CTL-6's held fixture turn")
        if (this.caseID === ctl6) return this.beginCtl6Stop(prepared(step.session))
        return this.beginFixtureStop(prepared(step.session))
      }
      case "session": {
        this.running(side)
        requireFact(!this.sessions.has(step.as), "Duplicate named planned session")
        this.sessions.set(step.as, { side, id: await session(home, this.#label()) })
        return
      }
      case "reply": return this.reply(side, step)
      case "prompt": {
        const responder = this.#pending(side, step.text)
        requireFact(responder, "An exact planned reply must precede the native prompt")
        const id = prepared(step.session)
        requireFact(!responder.recipient || responder.recipient === id, "The native prompt conflicts with its planned recipient")
        responder.recipient = id
        await prompt(home, id, step.text)
        return
      }
      case "unhold": {
        const responder = this.#pending(side, step.to)
        requireFact(responder?.unhold, "No exact planned model hold to release")
        await seen(this.model, responder.label)
        if (this.caseID === ctl6) await this.ctl6StopWhileHeld(responder)
        responder.unhold()
        if (this.caseID === ctl6) await this.settleCtl6Stop(responder)
        return
      }
      case "settle": {
        await this.settle(side, prepared(step.session))
        if (side === "a" && step.session === "a.y" && wakeBoot(this.caseID)) {
          requireFact(this.#wakeRestart, "The killed source turn must have a separately armed native restart reply")
          await seen(this.model, this.#wakeRestart.label)
          await idle(home, this.#wakeRestart.session)
        }
        return
      }
      case "call": {
        const args = resolvePlanArgs(step.args, this.observation, this.sessions)
        if (this.caseID === "K-FI-H2d control" && step.as === "back") {
          requireFact(side === "b" && step.session === "b.h" && step.tool === "interlink" && args.kind === "return",
            "Expected the control's real holder return before the quiet window")
          await this.beginQuietWindow()
        }
        // H2c's free phase: A's task reached B's `h` at its release, so B's turn on it (its return and that call's
        // continuation) settles before the later message reaches the same session; native would promote a message
        // arriving mid-turn into the return's continuation. In the held phase the later message comes first.
        if (this.caseID === h2cCase && step.as === "free.late") await this.settle("b", foundSession(this.sessions, "b.free.h", "b").id)
        // H2c's held phase: the later message sent inside the window was refused with nothing written (K's verdict reads
        // that refusal), so B's one late-note reply is still unasked when the message is sent again after the release.
        if (this.caseID === h2cCase && step.as === "held.late.again") {
          const late = this.#replies.filter((reply) => reply.side === "b" && reply.cue === "Fixture H2c held late note")
          requireFact(late.length === 1 && !this.model.observations().some((seen) => seen.side === "b" && seen.label === late[0]!.label),
            "FINDING: H2c held: B received the later message before it was sent again after the release")
        }
        const { result } = await this.call(side, prepared(step.session), step.tool, args)
        this.#record(side, step.as, result, step.tool)
        if (this.caseID === s75 && step.as === "t") await this.armTaskClose()
        if (this.caseID === r1m1Restart && step.as === "back") {
          requireFact(side === "b" && step.session === "b.h" && step.tool === "interlink" && args.kind === "return", "Wrong R1M1 holder return")
          this.armR1m1Notices(prepared(step.session))
        }
        return
      }
      case "until": {
        const args = resolvePlanArgs(step.args, this.observation, this.sessions)
        // One monotonic budget from entering the step: K's `within` bounds everything the step waits on.
        const started = performance.now()
        const left = stepBudget(step.within)
        // K's copy plans poll sessions their homes' notices and returns wake: answer those first, so no status poll's
        // turn shares a request with one (each is a distinct exact cue), then poll, all within the same budget.
        const copied = copyCase(this.caseID)
        // Copy and slice-8 plans settle inputs before polling, so their polls take only what is left of K's window.
        // S75's held witness is K's `within` too: a listing that returns after it is not the witness K planned.
        const budgeted = copied || slice8Case(this.caseID) || this.caseID === h2cCase || (this.caseID === s75 && step.as === "b.held.peers")
        if (copied) {
          const id = prepared(step.session)
          await this.settleCopyNotices(side, id, () => left("the copy notices"))
          await this.settle(side, id)
        }
        // K's slice-8 plans: the notice or late input this session awaits is answered first, inside K's window.
        if (slice8Case(this.caseID)) await this.settleSlice8Inputs(side, step.session, left)
        // H2c: B's return to A's task is answered before the task's record polls the session it reaches.
        if (this.caseID === h2cCase && args.mode === "task") await this.settleH2cReturn(step.session, left)
        let polls = 0
        const result = await until(async () => {
          // A budgeted plan's poll starts only within K's window, and a true reading counts only if it returned within it.
          if (budgeted) left("the status polls")
          polls++
          const { result } = await this.call(side, prepared(step.session), "session_status", args)
          requireFact(result.state === "completed", "Native status poll did not complete")
          if (!meets(step.until, result.output)) return undefined
          if (budgeted) left("the last status poll")
          return result
          // Each poll is a native turn (two model requests). Only NH10 exposed's long wait for the copy's items to expire
          // backs off; every other status wait keeps the steady cadence its timed witnesses were reviewed with.
        }, budgeted ? left("settling the polled session") : step.within, "K's status predicate",
          this.caseID === nh10Exposed && side === "copy" && step.session === "copy.view" && args.mode === "peers" &&
            canonicalJSON(step.until) === canonicalJSON({ items: 0 }) ? STATUS_POLL_BACKOFF : undefined)
        if (copied) this.#untilSpans.push({ as: step.as ?? null, session: step.session, budget: step.within,
          spent: Math.round(performance.now() - started), polls })
        if (step.as) {
          this.status[step.as] = result.output
          this.#attestTool(side, step.as, result, "session_status")
          // A named peers reading, with the boot it was read on: the pre-K boot's downgrade permit reads it.
          if (args.mode === "peers") this.#peersReadings.set(side, { as: step.as, child: this.running(side).child, text: result.output })
        }
        return
      }
      case "arm": {
        const { cut, action, fire } = step.cut
        const { carrier } = this.running(side)
        if (action === "kill") {
          const planned = plannedCrash(this.caseID)
          requireFact(planned?.home === side && planned.cut === cut &&
            (cut === "k.tx.before-commit" ? this.#held.get(side)?.name === cut : !this.#held.has(side)),
            "Only the commissioned kill may be armed, after its preceding hold if any")
        }
        const start = await carrier.arm({ name: cut, action, repeat: fire })
        this.#armCursors.set(`${side}:${cut}:${action}`, start)
        return
      }
      case "reached": {
        if (this.caseID === barrierInterruptCase) return this.reachedInterrupt(side, step.cut)
        const { carrier } = this.running(side)
        const cut = await carrier.cut(step.cut, this.#armCursors.get(`${side}:${step.cut}:hold`) ?? 0, "hold")
        requireFact(cut.action === "hold" && !this.#held.has(side), "Expected exactly one reached hold for this proof")
        this.#held.set(side, cut)
        return
      }
      case "notice": {
        const item = outcomeItem(this.metadata, step.item)
        const id = prepared(step.session)
        if (this.caseID === r1m1Restart) {
          const proof = this.#reconcile
          requireFact(proof && side === "a" && step.item === "t" && step.as === "told" && Object.hasOwn(this.facts, "b.endpoint.after"),
            "Expected the exact A reconcile notice after B's restart")
          await seen(this.model, proof.label, step.within)
          await idle(home, id)
          const notice = await nativeNoticeReceipt(home, id, item, (text) => matchesReconcileReturn(text, proof.spans), proof.reply)
          this.status[step.as] = notice.text
          await this.#attestNotice(side, step.as, id, notice)
          await writeNew(path.join(this.homes.run.privateDir, "r1m1-a-reconcile.json"), { seq: notice.seq, at: notice.time })
        } else if (this.#cancel?.expected.task === item && this.#cancel.caller === id) {
          requireFact(step.contains === "Cancel of", "The cancel's plan expects a different native notice")
          const notice = await this.cancelNotice(step.within)
          this.status[step.as] = notice.text
          await this.#attestNotice(side, step.as, id, notice)
        } else {
           requireFact(step.item === "note" && step.contains === "was delivered to", "No exact native notice selector for this plan")
           const [notice] = await until(async () => {
             const candidates = await nativeNoticeCandidates(home, id, item, (text) => text.includes(step.contains))
             requireFact(candidates.length <= 1, "Duplicate native delivery notice")
             if (!candidates.length) return
             const matches = await nativeStoredNotices(home, id, item, this.passiveMatcher(item))
             requireFact(matches.length === 1 && matches[0].id === candidates[0].id,
               "Native delivery notice lacks the exact held-case text or stored-notice marker")
             return matches
          }, step.within, "native marked passive notice")
          this.status[step.as] = notice.text
          await this.#attestNotice(side, step.as, id, notice)
        }
        return
      }
      case "killed": {
        const boot = this.running(side)
        const cursor = this.#armCursors.get(`${side}:${step.cut}:kill`)
        const planned = plannedCrash(this.caseID)
        requireFact(planned?.home === side && planned.cut === step.cut && cursor !== undefined && !this.#held.has(side) && !boot.cuts.length,
          "Only the exact commissioned armed kill is allowed on its initial boot")
        const stop = this.#fixtureStop
        const wake = wakeBoot(this.caseID)
        if (this.caseID === s75) requireFact(stop?.boot === boot, "The close-report kill must follow the commissioned native Stop")
        // NH10 exposed: the in-turn task u, killed after its claim committed; the copy, not A, resumes that turn.
        const exposed = this.caseID === nh10Exposed
        const unserved = wake ? this.#pending("a", "Fixture go") : exposed ? this.#pending("a", "Fixture begin u") : undefined
        if (wake) requireFact(unserved && unserved.call?.name === "wake" && unserved.recipient === prepared("a.x"),
          "The exact native wake call must be in turn on the killed boot")
        if (exposed) requireFact(unserved && unserved.call?.name === "u" && unserved.recipient === prepared("a.caller"),
          "NH10 exposed's task u must be in turn on the killed boot")
        const cut = await boot.carrier.cut(step.cut, cursor, "kill")
        const killed = await boot.carrier.crash(cut)
        requireFact(killed.child === boot.child, "The cut did not exit its own exact boot")
        const retired = await this.homes.retireCrashRegistration(killed.child)
        this.#crashDatabase.set(side, retired.database)
        // A crash replaces any earlier clean stop: a downgrade permit binds only the latest exact stopped boot.
        this.#stopPaths.set(side, { child: boot.child, path: "crash" })
        this.#forgetBoot(side, boot)
        await writeNew(path.join(this.homes.run.privateDir, `killed-${side}-${step.cut}.json`), { cut, ...retired })
        if (this.caseID === s75 || this.caseID === s74 || wake || downgradeFamily(this.caseID) || exposed)
          requireFact(retired.registration === "removed", "Planned crash did not leave its exact still-matching registration")
        if (copyCase(this.caseID)) await this.#recordStoppedFile(side, killed.child)
        if (unserved) {
          const issued = await seen(this.model, unserved.label)
          const call = `FixtureCall${issued.call}`
          if (exposed) {
            await this.bindExposedClaim(retired.database, unserved.recipient!, call)
            // The copy resumes this turn; its exact input names the copy's folders, so it is armed once the copy exists.
            this.#exposedRestart = { unserved, call }
          } else this.armNativeRestart(side, unserved, call)
        }
        if (stop) {
          const response = await stop.answer
          if ("error" in response) throw response.error
          const stopped = this.snapshots["b.crash"] = offline(await this.homes.offlineDatabase(home))
          const target = outcomeItem(this.metadata, "t")
          requireFact(stopped.peerRows.some((row) => row.id === target && row.peer_service === this.installed.a.service &&
            row.state === "stopped") && !stopped.outbox.some((row) => row.task === target && row.kind === "notice"),
            "The exact native Stop must have closed T before the killed report write")
          await writeNew(path.join(this.homes.run.privateDir, "s75-interrupt.json"), { target, cut, requestedAt: stop.requestedAt, ...response.value })
          stop.held.unhold!()
          stop.held.consumed = true
          this.#fixtureStop = undefined
        }
        return
      }
      case "probe": {
        if (this.caseID === s74) return this.s74Probe(step)
        requireFact(isH2b(this.caseID) && side === "b" && step.item === "s" && this.#guards.has("guard") &&
          !this.#held.has("b") && !Object.hasOwn(this.facts, `${step.as}.exists`), "No exact guarded reservation probe")
        const boot = this.running(side)
        const before = await liveIncarnation(this.homes, boot.child)
        const probe = await probeReservedSession(home, this.reservedB(), outcomeItem(this.metadata, "s"))
        const after = await liveIncarnation(this.homes, boot.child)
        requireFact(before.pid === after.pid && before.born === after.born, "The native reservation probe crossed a fixture boot")
        this.facts[`${step.as}.exists`] = probe.exists
        this.facts[`${step.as}.prompted`] = probe.prompted
        this.facts[`${step.as}.at`] = probe.at
        await writeNew(path.join(this.homes.run.privateDir, "h2b-held-reservation.json"), {
          scope: "Authenticated native session lookup; no K rows read while running", before, probe, after,
        })
        return
      }
      case "seed": {
        requireFact(this.caseID === "K-FI-H2b closed" && side === "b" && step.item === "s" &&
          step.seed === "close-reserved-start" && !this.boots.has(side) && this.#seeded.length === 0,
          "Only one K-labelled seed may write the stopped H2b database")
        this.reservedB()
        this.#seeded.push(...seeds[step.seed](await this.homes.offlineDatabase(home), outcomeItem(this.metadata, step.item), Date.now()))
        return
      }
      case "endpoint": {
        requireFact(isR1m1(this.caseID) && side === "b" && !Object.hasOwn(this.facts, step.as), "Unexpected issued-listener endpoint step")
        const b = this.running("b")
        const a = this.running("a")
        const open = await b.carrier.cut("n.listener.after-open", 0, "observe")
        const port = open.listenerPort
        const bBirth = await liveIncarnation(this.homes, b.child)
        const aBirth = await liveIncarnation(this.homes, a.child)
        requireFact(typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 &&
          port !== home.port && Number.isSafeInteger(open.at) && open.at <= bBirth.at &&
          b.carrier.events.filter((event) => event.type === "cut" && event.name === "n.listener.after-open").length === 1 &&
          !b.carrier.events.some((event) => event.type === "listener-capture-failed" && event.sequence === open.sequence),
          "Only one actual issued B loopback peer listener can supply the endpoint")
        if (step.as === "b.endpoint.before") {
          requireFact(!this.#r1m1Before, "Duplicate initial endpoint witness")
          this.#r1m1Before = { a, b }
        } else {
          requireFact(step.as === "b.endpoint.after" && this.#r1m1Before?.a === a &&
            (this.#r1m1Before.b === b) === (this.caseID === "K-FI-R1M1 no change"),
            "A must stay the same owned boot, and B must follow the selected restart/control plan")
        }
        const endpoint = `https://127.0.0.1:${port}/peer/v1`
        await writeNew(path.join(this.homes.run.privateDir, `${step.as}.json`), { endpoint, open, aBirth, bBirth })
        this.facts[step.as] = endpoint
        return
      }
      case "n-off": {
        requireFact(side === listenerLossSide(this.caseID) && !Object.hasOwn(this.facts, step.as),
          "Only the named home's own issued listener may be closed once")
        const held = this.#held.get(side)
        if (this.caseID === "K-FI-NH11 (h)")
          requireFact(held?.name === "k.open.before-cut", "Expected A held immediately before its link cut")
        if (this.caseID === "K-FI-NH11 (i)")
          requireFact(held?.name === "k.decision.before-gate", "Expected B held at its actual receiver decision")
        if (this.caseID === "K-FI-NH11 (i) control")
          requireFact(!held && this.calls.get("t")?.result.state === "completed",
            "The receiver decision control must complete its native call before loss")
        const { carrier } = this.running(side)
        const opened = await carrier.cut("n.listener.after-open", 0, "observe")
        const closed = await carrier.closeListener(opened)
        if (this.caseID === "K-FI-NH11 (i)")
          requireFact(closed.openSessions > 0, "The held receiver decision had no owned accepted session to close")
        await writeNew(path.join(this.homes.run.privateDir, `listener-window-${step.as}.json`), { opened, held, ...closed })
        this.facts[step.as] = true
        return
      }
      case "mark": {
        const planned = windowPlan(this.caseID, step.as)
        requireFact(planned?.side === side && windowMarks(this.caseID)[this.#markedWindows] === step.as, "Unexpected fixture mark or order")
        const fromMark = step.as === "armed" || step.as === "resolved"
        if (fromMark) await this.beginQuietWindow(side)
        const window = this.#quietWindow
        requireFact(window && !window.mark && window.side === side && window.boot === this.running(side),
          "Mark must name the exact commissioned boot")
        const child = fromMark ? window.begin : await window.boot.carrier.clockBeacon()
        const clock = fixtureClock()
        window.mark = { as: step.as, child, clock }
        this.#markedWindows++
        this.facts[`${step.as}.at`] = clock.at
        this.facts[`${step.as}.mono`] = clock.mono
        this.facts[`${step.as}.child.at`] = child.at
        this.facts[`${step.as}.child.mono`] = child.mono
        return
      }
      case "count": {
        if (this.caseID === check2Case) return this.countBootCuts(side, step)
        const window = this.#quietWindow
        const mark = window?.mark
        const planned = mark && windowPlan(this.caseID, mark.as)
        requireFact(window && mark && planned && mark.as === step.since && planned.side === side &&
          Object.hasOwn(planned.counts, step.as) && planned.counts[step.as] === step.cut, "Uncommissioned cut count")
        if (mark.as === "armed") await this.endQuietWindow("armed.end")
        const finish = window?.finish
        requireFact(window && mark && finish && step.since === mark.as && window.boot === this.running(side) &&
          !Object.hasOwn(this.facts, step.as), "Counter must name this exact fenced quiet window")
        const { hits, last, lastMono } = countedCuts(finish.events, step.cut)
        await writeNew(path.join(this.homes.run.privateDir, `cuts-${step.as}.json`), {
          cut: step.cut, from: mark.clock.at, fromMono: mark.clock.mono, until: finish.end.at, untilMono: finish.end.mono,
          fromChildSequence: mark.child.cutSequence, throughChildSequence: finish.child.cutSequence,
          events: hits, birth: window.boot.child.birth,
        })
        this.facts[step.as] = hits.length
        this.facts[`${step.as}.last`] = last
        this.facts[`${step.as}.last.mono`] = lastMono
        return
      }
      case "conflict": {
        if (waitingCase(this.caseID) === "restored") return this.waitingAddress(step)
        const b = this.#stopped.get("b")
        requireFact(this.caseID === "K-FI-H2d held" && side === "b" && b && step.action === "equivocate" &&
          !Object.hasOwn(this.facts, `${step.as}.at`), "Expected the commissioned stopped B signer's one top conflict")
        const a = this.running("a").child
        const before = await liveIncarnation(this.homes, a)
        const signed = await signedFixtureAddress(this.homes, b, this.installed.b, { step: "conflict-top" })
        const after = await liveIncarnation(this.homes, a)
        requireFact(before.pid === after.pid && before.born === after.born && signed.before.state === "valid" && signed.after.state === "held" &&
          signed.before.admission === signed.after.admission, "Signed conflict did not hold the same admission while A stayed in its boot")
        await writeNew(path.join(this.homes.run.privateDir, "h2d-signed-conflict.json"), { before, signed, after })
        this.facts[`${step.as}.at`] = after.at
        return
      }
      case "notices": {
        if (copyCase(this.caseID)) {
          // The copy plans' counts (zero included): each home's own notices to the named session, every expected one
          // answered first; counted by exact ID live and re-counted from the stopped home before scoring.
          const id = prepared(step.session)
          await this.settleCopyNotices(side, id, 60_000)
          if (side === "copy") await this.settleCopyRestart()
          const task = step.item === undefined ? undefined : outcomeItem(this.metadata, step.item)
          const contains = step.contains
          return this.#countNotices(side, step.as, id, task, `text contains ${JSON.stringify(contains)}`, (text) => text.includes(contains))
        }
        if (isR1m1(this.caseID)) {
          const id = prepared(step.session)
          const restart = this.caseID === r1m1Restart
          const proof = this.#reconcile
          requireFact(side === "a" && (restart ? proof && step.item === "t" && step.as === "told.count" :
            step.item === undefined && step.as === "rounds"), "Unexpected R1M1 notice count")
          const task = step.item === undefined ? undefined : outcomeItem(this.metadata, step.item)
          return this.#countNotices(side, step.as, id, task, "reconcile notice", isReconcileNotice)
        }
        requireFact(step.item === "note" && step.contains === "was delivered to", "No exact native stored-notice selector for this plan")
        const item = outcomeItem(this.metadata, step.item)
        const contains = step.contains
        return this.#countNotices(side, step.as, prepared(step.session), item, `text contains ${JSON.stringify(contains)}`,
          (text) => text.includes(contains))
      }
      case "release": {
        const cut = this.#held.get(side)
        requireFact(cut?.name === step.cut, "Expected this home's exact reached hold")
        // CHECK-2's lease release keeps the child's own fence: every cut before the held work continued.
        if (this.caseID === check2Case && cut.name === "n.lease.acquired") {
          requireFact(!this.#check2Release, "CHECK-2 releases its lease hold once")
          this.#check2Release = await this.running(side).carrier.resumeFenced(cut)
        } else this.running(side).carrier.resume(cut)
        this.#held.delete(side)
        if (this.caseID === h2cCase && cut.name === "k.claim.after-commit") await this.settleH2cTask(side)
        if (this.caseID === s75 && cut.name === "k.resume.before-gate") await this.settleTaskClose()
        const unready = this.#unready.get(side)
        if (unready) {
          requireFact(cut.name === "n.lease.acquired" && this.running(side).child === unready, "Only the lease-held launch awaits ready")
          await this.homes.ready(home, unready)
          this.#unready.delete(side)
        }
        return
      }
      case "helper": {
        if (step.action === "enroll") return this.enrollCopy(side, step)
        if (slice8Case(this.caseID)) return this.slice8Helper(side, step)
        requireFact(!step.background && !step.when && step.action === "retire", "Only the assigned synchronous retirement is commissioned")
        return side === "b" ? this.retireB(step.as) : waitingCase(this.caseID) ? this.retireWaitingA(step.as) : this.retireCrashPlanA(step.as)
      }

      case "revert": {
        requireFact(this.caseID === "K-FI-NH4 (p)" && side === "b" && step.session === "b.r" && this.boots.has(side) &&
          (step.action === "stage" ? !this.#revert : this.#revert && this.#revert.committed === undefined),
          "Only NH4 (p)'s one staged-then-committed revert on B's idle session is commissioned")
        const id = prepared(step.session)
        if (step.action === "stage") {
          const messageID = await userMessageByText(home, id, step.at)
          const staged = await revertSession(home, id, "stage", messageID)
          this.#revert = { messageID, staged }
        } else this.#revert!.committed = await revertSession(home, id, "commit")
        await writeNew(path.join(this.homes.run.privateDir, `revert-${step.action}.json`), { session: id, ...this.#revert })
        return
      }
      case "read": {
        requireFact(!this.boots.has(side) && !this.#preK.has(side) && !Object.hasOwn(this.snapshots, step.as), "Duplicate or live K verdict snapshot")
        const file = await this.homes.offlineDatabase(home)
        this.snapshots[step.as] = offline(file)
        // S74: which native inputs and sessions existed when A stopped after its first boot (first-admission witness).
        if (this.caseID === s74 && step.as === "a.before") this.#s74Before = storedIDs(file)
        return
      }
      default: throw new Error(`Uncommissioned plan operation ${(step as { readonly step: string }).step}`)
    }
  }

  /**
   * CHECK-2: every hit of the named cut this boot's child has emitted so far, fenced by the child's own clock beacon
   * (its reply follows every earlier cut event on the same IPC stream). The whole boot is the window: K's branch stores
   * once per boot, and the plan reads the count while the lease is held and again once A is linked.
   */
  private async countBootCuts(side: Side, step: Extract<Step, { step: "count" }>) {
    const held = this.#held.get(side)?.name === "n.lease.acquired"
    requireFact(side === "a" && step.since === undefined && step.cut === "k.branch.after-storage" &&
      ((step.as === "held.storage" && held && this.#unready.has(side)) ||
        (step.as === "after.storage" && !held && !this.#unready.has(side) && typeof this.status["linked.own"] === "string")) &&
      !Object.hasOwn(this.facts, step.as), "Uncommissioned CHECK-2 cut count")
    const boot = this.running(side)
    const beacon = await boot.carrier.clockBeacon()
    // The whole boot's cut stream to the beacon, complete and in emission order (no IPC gap), not a prefix sample.
    const stream = windowCuts(boot.carrier.events, bootOrigin, beacon)
    const hits = stream.filter((event) => event.name === step.cut)
    let fence: { release: ClockBeacon; before: number; after: number } | undefined
    if (step.as === "after.storage") {
      // The held count's claim, carried through the actual release: no storage hit up to the child's release fence,
      // exactly the one hit after it.
      const release = this.#check2Release
      requireFact(release && release.cursor < beacon.cursor && release.cutSequence <= beacon.cutSequence, "CHECK-2's release fence is missing")
      const before = hits.filter((event) => event.sequence <= release.cutSequence).length
      fence = { release, before, after: hits.length - before }
      requireFact(before === 0, "A storage hit preceded the lease's actual release")
    }
    await writeNew(path.join(this.homes.run.privateDir, `cuts-${step.as}.json`), {
      cut: step.cut, scope: "every hit of this exact boot's child, complete to its own clock beacon", beacon, events: hits,
      streamLength: stream.length, ...(fence ? { fence } : {}), birth: boot.child.birth,
    })
    this.facts[step.as] = hits.length
  }

  async releaseInFlight() {
    const failures: string[] = []
    for (const [name, guard] of this.#guards) {
      try { await guard.release() } catch { failures.push(name) }
    }
    this.#guards.clear()
    for (const reply of this.#replies) reply.unhold?.()
    for (const [side, cut] of this.#held) {
      try { this.running(side).carrier.resume(cut) } catch { failures.push(side) }
    }
    this.#held.clear()
    return failures
  }

  async evidence(plan: Plan) {
    const attested = await this.attestStopped()
    await this.proveStoppedReplays()
    if (this.caseID === ctl6) {
      // The re-upgraded B's one close report, joined by ID to A's stopped typed notice for the same task and holder.
      const notice = this.#taskClose
      requireFact(notice?.item, "K-CTL-6 needs A's attested close notice")
      const reports = this.snapshots.b?.outbox.filter((row) => row.kind === "notice" && row.task === notice.task && row.notice_key === "close") ?? []
      requireFact(reports.length === 1 && reports[0]!.id === notice.item && reports[0]!.delivery === "accepted",
        "FINDING: stopped B's one accepted close report does not carry A's notice ID")
      const atA = this.snapshots.a?.peerRows.filter((row) => row.id === notice.item) ?? []
      requireFact(atA.length === 1 && atA[0]!.kind === "notice" && atA[0]!.notice === "stopped" && atA[0]!.task === notice.task &&
        atA[0]!.recipient_session === notice.caller && atA[0]!.peer_service === this.installed.b.service &&
        atA[0]!.peer_session === notice.holder, "FINDING: stopped A's typed close notice does not tie to the caller, task and B's holder")
      // The order the scripted model saw must be the order A's stopped native records hold, by ID (promotion clears the
      // rows' payload). Report first: the report itself woke the caller, with no history label. Reconcile first: one
      // round notice for T woke it (no stored-notice marker), and the report carries its earlier-state label.
      const stoppedA = this.snapshots.a
      requireFact(stoppedA, "K-CTL-6 needs A's stopped snapshot")
      const reportNative = stoppedA.native[notice.item]
      const earlier = InterlinkText.peer.history.earlier
      const waking = notice.receipt?.id
      const round = waking === undefined ? undefined : stoppedA.localRows.find((row) => row.id === waking)
      requireFact(reportNative !== undefined && (notice.order === "report-first"
        ? waking === notice.item && !reportNative.text.includes(earlier)
        : notice.order === "reconcile-first" && notice.report?.id === notice.item && waking !== notice.item &&
          reportNative.text.includes(earlier) && round?.kind === "notice" && round.notice === "delivery" &&
          round.task === notice.task && round.recipient_session === notice.caller && stoppedA.native[waking!]?.stored === false),
        "FINDING: stopped A's native records do not hold the designed order the model observed")
      await writeNew(path.join(this.homes.run.privateDir, "ctl6-close-join.json"), {
        order: notice.order, report: { id: reports[0]!.id, attempts: reports[0]!.attempts, delivery: reports[0]!.delivery },
        notice: notice.item, waking, native: { report: reportNative, waking: waking === undefined ? undefined : stoppedA.native[waking] },
      })
    }
    if (copyCase(this.caseID)) await this.proveCopy()
    if (this.caseID === barrierCommitCase || this.caseID === barrierInterruptCase) await this.proveBarrier()
    requireFact(!this.#failureFact, "A requested post-rerun failure count was not observed")
    requireFact(!this.#retirementNotices.length, "A commissioned native retirement reply was not witnessed")
    requireFact(this.#markedWindows === windowMarks(this.caseID).length && (!this.#markedWindows || this.#quietWindow?.finish),
      "A commissioned fixture window was not completed")
    if (wakeBoot(this.caseID) || this.caseID === s74) {
      const restarted = this.#wakeRestart
      requireFact(restarted && !this.boots.has("a"), "Native restart witness is limited to the stopped original source")
      // S74's original boot was stopped gracefully with its call held; RK2c's call was killed or stopped by its own plan.
      const proof = await stoppedRestartReceipt(this.home("a"), restarted.session, restarted.call, restarted.reply,
        this.caseID === s74 ? "stop" : "kill")
      if (this.caseID === s74) {
        const local = this.#s74Starts.get("local")
        requireFact(local && this.snapshots["a.before"]?.localRows.some((row) => row.id === local.item && row.sender_message === proof.toolMessage),
          "The original interrupted native call must own the stopped local reservation")
      }
      await writeNew(path.join(this.homes.run.privateDir, this.caseID === s74 ? "s74-native-restart.json" : "rk2c-native-restart.json"), proof)
    }
    if (isCheck1(this.caseID)) this.proveCheck1()
    if (this.caseID === h2cCase) {
      // The record first: a stepped clock leaves the row inconclusive, and its raw times are still kept.
      await this.writeH2cAddedRow()
      const step = steppedExchange(this.facts, H2D_CLOCK_STEP_TOLERANCE_MS)
      await writeNew(path.join(this.homes.run.privateDir, "h2c-exchange-clocks.json"), {
        scope: "Each phase's exchange (start-end) and whole phase (begin-done) on the controller's wall and monotonic clocks",
        tolerance: H2D_CLOCK_STEP_TOLERANCE_MS, stepped: step ?? null,
      })
      if (step) throw new CaseInconclusive(`H2c's ${step.phase} ${step.span}: wall ${step.wall} ms against monotonic ${step.mono} ms; rerun`)
    }
    if (this.caseID === s75) {
      const notice = this.#taskClose
      requireFact(notice?.item && !this.#fixtureStop && this.snapshots.b?.outbox.some((row) => row.id === notice.item &&
        row.task === notice.task && row.kind === "notice"), "Stopped B's actual close report must match A's attested peer notice")
    }
    if (this.caseID === s74 || this.caseID === s75) await this.proveStoppedTimes()
    requireFact(!this.#resumedStart && this.#seeded.length === (plan.case === "K-FI-H2b closed" ? 1 : 0),
      "A reserved start or labelled seed did not match the commissioned plan")
    if (plan.case === "K-H-SMOKE") {
      const a = this.snapshots.a
      const start = outcomeItem(this.metadata, "start")
      requireFact(a?.outbox.some((row) => row.id === start && row.kind === "start" && row.peer_session === this.#startRecipient),
        "Stopped A must name the same started B session that gave the native first reply")
    }
    if (plan.case === "K-H-SMOKE" || plan.case === "K-H-RETRY" || plan.case === "K-H-RETRY control") {
      const b = this.snapshots.b
      const queued = outcomeItem(this.metadata, "queued")
      const from = this.installed.a.service
      const to = this.installed.b.service
      const cancelled = b?.receipts.find((row) => row.id === this.#cancelOutcomeItem && row.kind === "cancel" &&
        row.target === queued && row.peer_service === from && row.decision === "accepted")
      const sent = this.snapshots.a?.outbox.find((row) => row.id === this.#cancelOutcomeItem && row.kind === "cancel" && row.task === queued &&
        row.peer_service === to && row.delivery === "accepted")
      requireFact(sent && cancelled?.result?.kind === "cancelled" &&
        object(cancelled.result.input).kind === "withdrawn-before-read" &&
        b?.peerRows.some((row) => row.id === queued && row.peer_service === from && row.state === "cancelled" && row.read_seq === null),
        "The exact native continuation must identify the accepted cancel and B's still-unread target")
      this.facts["cancel.attempts"] = sent.attempts
      this.facts["cancel.claimed.at"] = sent.last_attempt_at
    }
    const verdict = verdicts[plan.case](this.observation)
    await writeNew(path.join(this.homes.run.privateDir, "tranche-evidence.json"), {
      case: plan.case,
      ...this.observation,
      stoppedAttested: attested,
      ...(this.#h2cRecord ? { h2cAddedRow: this.#h2cRecord } : {}),
      verdict,
    })
    return verdict
  }
}

/** Only the canonical CP comparisons may be added beside K's order. The caller supplies those existing functions. */
export async function runInitialPlan(
  driver: TrancheDriver,
  plan: Plan,
  compare?: {
    atLinkedPair(driver: TrancheDriver): Promise<void>
    beforeFirstAStop(driver: TrancheDriver): Promise<void>
  },
) {
  let completed = 0
  try {
    for (const side of ["b", "a"] as const) {
      const setup = plan.setup[side]
      requireFact(setup, "Expected an explicit setup for each commissioned home")
      if (setup.state === "linked") {
        await driver.start(side, setup.boot)
        await driver.proveSetupLinked(side, "initial")
      } else await driver.proveFreshEnrolled(side)
    }
    if (compare) {
      await compare.atLinkedPair(driver)
      await driver.proveSetupLinked("a", "after-controls")
    }
    let comparedRemote = false
    for (const step of plan.steps) {
      if (compare && !comparedRemote && step.step === "stop" && step.home === "a") {
        await compare.beforeFirstAStop(driver)
        comparedRemote = true
      }
      await driver.execute(step)
      completed++
    }
    if (compare) requireFact(comparedRemote, "K's smoke never reached the native remote-status comparison")
    await driver.settleOutstandingNotices()
    if (driver.boots.has("b")) await driver.stop("b")
    // Every verdict input is re-read stopped, so a home the plan left running stops here, after its last step.
    if (driver.boots.has("a")) await driver.stop("a")
    driver.model.assertConsumed()
    return await driver.evidence(plan)
  } finally {
    const unreleased = await driver.releaseInFlight()
    // Secondary diagnostic only; preserve the primary case failure and let Homes.close prove or report final teardown.
    await writeNew(path.join(driver.homes.run.privateDir, "tranche-progress.json"), {
      case: plan.case, completed, next: plan.steps[completed]?.step, status: driver.status, facts: driver.facts, unreleased,
    }).catch(() => undefined)
  }
}
