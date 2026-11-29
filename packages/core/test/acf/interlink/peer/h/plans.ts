// ACF: CP-ocp-113 slice 8 (CP-ocp-115's H cases). K's case plans: for each of K's H cases, its homes and the steps
// in order (which home, which session, which tool and arguments, what to wait for), and the names under which the
// harness records what K's verdict reads (`verdicts.ts`). CP-ocp-115 runs the steps: the processes, roots, turns and
// the child's hold, fail, interrupt and kill actions are its own (CP-ocp-115 §3). Tranches 1 and 2. Synthetic texts.
import type { KCut, KTestControls } from "@opencode/core/acf/interlink/contract"
import type { CaseName, Until } from "./verdicts"

export type Home = "a" | "b" | "copy"
/** One of N's cuts on the same carrier (`n.lease.acquired`, `n.store.validity-return`, ...): N's names, N's port. */
export type NCut = `n.${string}`

/**
 * A value resolved when its step runs: a fact the harness recorded (`<home>.service`, `<home>.project`), a session a
 * `session` step made, or the item ID of a recorded call (`metadata[name].id`). A reply's values resolve when the
 * reply is made.
 */
export type Ref = { readonly fact: string } | { readonly session: string } | { readonly item: string }
export type Arg = string | number | boolean | Ref
export type Args = Readonly<Record<string, Arg | readonly Arg[]>>

/**
 * One of K's cuts (or N's, by its name), at a boot or armed on a running home: hold until released, fail, interrupt,
 * or kill the process. A cut with no rule is still reported to the harness as passed (`observe`); `count` reads those.
 * A `once` rule is spent when it fires, so a second rule may be armed on the same cut while its hold is outstanding.
 */
export interface Cut {
  readonly cut: KCut | NCut
  readonly action: "hold" | "fail" | "interrupt" | "kill"
  readonly fire: "once" | "every"
}
/** How a home starts: the carrier's kernel part (cuts, K's shortened settings) and N's listener fault. */
export interface Boot {
  readonly cuts?: readonly Cut[]
  readonly settings?: KTestControls["settings"]
  readonly listenerOff?: true
  /**
   * The build the home runs: the product under test by default; `pre-K`, the native line before K (acf-main-v2
   * `7871ef6294`, CP-ocp-113 §15.1). Check 1 runs on the product build: its terminal reader is N-02's own
   * (`network/store.ts` `ended`, since `84fb760ff8`), and no commit has K and N's store without it.
   */
  readonly build?: "pre-K"
  /**
   * S74's slow native preparation, by an ordinary project test plugin's `session` `prompt` hook
   * (`core/session/prompt.ts:43-56`), which waits this long only for an Interlink start's first prompt: the hook's
   * `metadata.acf.interlink.kind` is `"task"` and `metadata.acf.interlink.task` equals its `messageID`. A start's first
   * prompt is the one `sessions.prompt` call whose ID is the start row's own ID, with the row's stored metadata
   * (`il/send.ts:604-612`; `il/rows.ts:291-301`, and K's peer rows alike). Every other prompt, the controller's own
   * turns included, carries no such marker and passes at once; a task to an existing session is admitted to its inbox
   * and never meets this hook.
   */
  readonly slowPromptMs?: number
}

/** What a session's scripted model does when the named input arrives (its text contains `to`). */
export type Reply = { readonly text: string } | { readonly tool: "interlink"; readonly args: Args; readonly as: string }

export type Step =
  /**
   * Start a stopped home, on its own port again. `as` may name the start for the harness's evidence (its launch to the
   * authenticated `/api/info` and the longest synchronous span it saw in the child); no K verdict reads either since
   * K-FI-H2c's held boot was withdrawn, and no plan names one.
   */
  | { readonly step: "start"; readonly home: Home; readonly boot?: Boot; readonly as?: string }
  /** Stop a running home, gracefully; `whileHeld` stops it with a reached hold still held (the stop interrupts it). */
  | { readonly step: "stop"; readonly home: Home; readonly whileHeld?: true }
  /** Wait until the home's child carried out the armed `kill` at the cut, and confirm the process ended. */
  | { readonly step: "killed"; readonly home: Home; readonly cut: KCut | NCut }
  /**
   * CP-ocp-114's helper on a stopped home. Records `<as>.result` (the reply's type) and, for `enroll`, the home's
   * new `<home>.service`. `background` starts it and goes on (`helper-done` waits); `when` runs it only if a fact
   * holds that value; no plan uses either now. N's publication is one try at the host registry's guard: it answers
   * `busy` while any process holds the guard, and never waits for it (`network/store.ts:1186-1191`).
   */
  | {
      readonly step: "helper"
      readonly home: Home
      readonly action: "enroll" | "retire"
      readonly as: string
      readonly background?: true
      readonly when?: { readonly fact: string; readonly is: string }
    }
  | { readonly step: "helper-done"; readonly home: Home; readonly as: string }
  /** A new top-level session on a running home, named for later steps. */
  | { readonly step: "session"; readonly home: Home; readonly as: string }
  /** Arm a session's reply to an input still to arrive; `hold` keeps that turn running until `unhold`. */
  | { readonly step: "reply"; readonly home: Home; readonly to: string; readonly with: Reply; readonly hold?: true }
  | { readonly step: "unhold"; readonly home: Home; readonly to: string }
  /** A user message to a session (its turn answers by an armed reply). */
  | { readonly step: "prompt"; readonly home: Home; readonly session: string; readonly text: string }
  /**
   * A turn in which the session calls one tool. Records `status[as]` (the tool's output, a success or a refusal) and,
   * for an `interlink` success, `metadata[as]`.
   */
  | {
      readonly step: "call"
      readonly home: Home
      readonly session: string
      readonly tool: "interlink" | "session_status"
      readonly args: Args
      readonly as: string
    }
  /** Wait until the session is idle. */
  | { readonly step: "settle"; readonly home: Home; readonly session: string }
  /** Poll `session_status` with `args` until K's predicate holds (`meets`), within `within` ms; `as` records the text. */
  | {
      readonly step: "until"
      readonly home: Home
      readonly session: string
      readonly args: Args
      readonly until: Until
      readonly within: number
      readonly as?: string
    }
  /** Arm a cut on a running home. */
  | { readonly step: "arm"; readonly home: Home; readonly cut: Cut }
  /** Wait until the home reports the cut reached; `release` lets a held cut go on. */
  | { readonly step: "reached"; readonly home: Home; readonly cut: KCut | NCut }
  | { readonly step: "release"; readonly home: Home; readonly cut: KCut | NCut }
  /**
   * Remember where the home's reported cuts stand now, for a later `count`. Records the controller's pair, `<as>.at`
   * (wall, epoch ms) and `<as>.mono`, read at one instant, and the child's own pair at its mark beacon, `<as>.child.at`
   * and `<as>.child.mono`. `mono` (here, on `clock` and on every cut event) is milliseconds on that process's own
   * monotonic clock: Bun's `process.hrtime` is process-relative on Windows (Bun 1.4.2), so a `mono` is compared only
   * with the same process's, never across processes. Cuts belong to the window by the child's `cutSequence` between
   * its mark and end beacons.
   */
  | { readonly step: "mark"; readonly home: Home; readonly as: string }
  /**
   * How many times the running home's child passed the cut (any action) since the mark (or its start): `facts[as]`;
   * with at least one hit, `facts[<as>.last]` is the latest counted hit's time, the child's `at` (epoch ms, taken at
   * the cut itself), and `facts[<as>.last.mono]` its `mono` (both null when there is none).
   */
  | {
      readonly step: "count"
      readonly home: Home
      readonly cut: KCut | NCut
      readonly since?: string
      readonly as: string
    }
  /**
   * The harness's own clock now, in epoch milliseconds: `facts[as]`; and `facts[<as>.mono]`, read at the same instant.
   * At a window's end (`as` = `<mark>.end`) the child's own pair at its end beacon too: `<mark>.child.end` and
   * `<mark>.child.end.mono`.
   */
  | { readonly step: "clock"; readonly as: string }
  /**
   * The running home's own peer endpoint for its current boot, as its child witnessed the issued listener at
   * `n.listener.after-open`: `facts[as]` is `https://127.0.0.1:<port>/peer/v1`, the URL N composes and publishes
   * (`network/transport.ts:741-758`; N binds loopback port 0, so every boot takes a new port).
   */
  | { readonly step: "endpoint"; readonly home: Home; readonly as: string }
  /**
   * N1 (CP-ocp-115, the F5 assessment): close the running home's own issued N listener after N opened it, witnessed
   * (`facts[<as>]` true once the loss is observed). N's dispatch goes off; native keeps answering.
   */
  | { readonly step: "n-off"; readonly home: Home; readonly as: string }
  /**
   * N2: a short-lived owned holder takes the shared registry's real guard (`Vault.read()`) and keeps it until
   * `store-release`. Records `<as>.held.at` and `<as>.released.at`, the harness's receipts of each, in epoch ms.
   */
  | { readonly step: "store-hold"; readonly as: string }
  | { readonly step: "store-release"; readonly as: string }
  /**
   * N4a, N's signed fixture through N's own writer: `equivocate` publishes a conflicting equal-highest address version
   * for the home (every peer's view of it reads `held`); `resolve` publishes a clean higher version (valid again, the
   * same admission pair). Records `<as>.at`.
   */
  | { readonly step: "conflict"; readonly home: Home; readonly action: "equivocate" | "resolve"; readonly as: string }
  /**
   * The separate native notice (a stored notice in the session) that names the recorded call's item, waited for
   * within `within` ms; its text is recorded as `status[as]`. A `call` followed by this step for the same item
   * returns at the tool's own output and does not wait for the notice itself.
   */
  | {
      readonly step: "notice"
      readonly home: Home
      readonly session: string
      readonly item: string
      readonly contains: string
      readonly within: number
      readonly as: string
    }
  /** How many of the session's stored notices contain `contains` (and name the item, when given): `facts[as]`. */
  | {
      readonly step: "notices"
      readonly home: Home
      readonly session: string
      readonly item?: string
      readonly contains: string
      readonly as: string
    }
  /**
   * Native's own account of the session a first task made: the recorded call's item (a start's session at its
   * recipient), or the local start whose first prompt is `prompt`. Records `<as>.exists`, `<as>.prompted` (its first
   * prompt is a user message there) and `<as>.at` (epoch ms), read through native's API on the running home. On a boot
   * with `slowPromptMs`, also `<as>.hooked` (that first prompt has entered the slow hook and not left it) and
   * `<as>.entered` (epoch ms it entered, `null` if it has not), from the hook's own events.
   */
  | {
      readonly step: "probe"
      readonly home: Home
      readonly as: string
      readonly item?: string
      readonly prompt?: string
    }
  /**
   * Native's revert (a user's undo), on an idle session: native refuses both acts while a turn runs
   * (`core/session/session.ts:385,414`). `stage` marks the revert to before the session's user message containing
   * `at`, messages only (`files: false`); while it stays staged native wakes no turn. `commit` confirms it: the
   * transcript from that message on, and the inbox inputs enqueued since, are deleted (`core/session/projector.ts:938-960`).
   */
  | {
      readonly step: "revert"
      readonly home: Home
      readonly session: string
      readonly action: "stage"
      readonly at: string
    }
  | { readonly step: "revert"; readonly home: Home; readonly session: string; readonly action: "commit" }
  /** A labelled seed (`seeds.ts`) on a stopped home: what no real turn reaches; the rows it wrote are reported. */
  | { readonly step: "seed"; readonly home: Home; readonly seed: "close-reserved-start"; readonly item: string }
  /**
   * Co-owner check 1's store state, through N's own code only, with every home stopped: under `of`'s stopped helper
   * lease, N's `Vault.enrollKey` loads the host's enroll signer; N's `InterlinkNetworkIdentity.signRecord` signs one
   * `profile-end` terminal record (issuer role `enroll`, scope the host context; data `profileID` the local profile's own
   * host ID) naming exactly `of`'s home grant, its authority record and its admission, `transitionVersion` `"1"`, and
   * `newProfileID`, the later profile's host ID (`network/store.ts:1954-1966`, read by `ended` at `:1968-2040`); it
   * joins the active local profile's `records`, `endRecordIDs` and `issuedHashes`; N's guarded `Vault.publish` under
   * that lease publishes it. The local profile stays active: 1a's attach gives an active own fact only on the active
   * local profile (`network/store.ts:1517`), so the later profile is named by the record, never made active.
   */
  | { readonly step: "n-fixture"; readonly name: "later-profile-end"; readonly of: Home }
  /** The user's Stop of the session's running turn. */
  | { readonly step: "stop-session"; readonly home: Home; readonly session: string }
  /** K's rows from a stopped home's database (`read.ts`), recorded as `rows[as]`. */
  | { readonly step: "read"; readonly home: Home; readonly as: string }
  /** A full copy of a stopped home (CP-ocp-114 H-COPY): its roots, data and state. */
  | { readonly step: "copy"; readonly from: Home; readonly to: Home }
  | { readonly step: "elapse"; readonly ms: number; readonly why: string }
  /** A fact only the harness can see, recorded under `name`. */
  | { readonly step: "fact"; readonly name: string; readonly what: string }

/** A home before the steps: `linked` (enrolled, started and `on`) or `enrolled-stopped` (never started with K). */
export interface Setup {
  readonly state: "linked" | "enrolled-stopped"
  readonly boot?: Boot
}

export interface Plan {
  readonly case: CaseName
  readonly setup: Readonly<Partial<Record<Home, Setup>>>
  readonly steps: readonly Step[]
  /** Judged on another case's run instead of its own. */
  readonly judgedOn?: CaseName
  /** What the plan relies on, and what stays for a later tranche. */
  readonly notes?: string
}

const service = (home: Home): Ref => ({ fact: `${home}.service` })
const at = (session: string): Ref => ({ session })
const item = (name: string): Ref => ({ item: name })
const linked = { state: "linked" } as const
const MINUTE = 60_000
const status = (
  home: Home,
  session: string,
  until: Until,
  as?: string,
  args: Args = {},
  within = 2 * MINUTE,
): Step => ({
  step: "until",
  home,
  session,
  args,
  until,
  within,
  ...(as === undefined ? {} : { as }),
})
const peers = (home: Home, session: string, until: Until, as?: string, within?: number) =>
  status(home, session, until, as, { mode: "peers" }, within)
const record = (home: Home, session: string, task: string, until: Until) =>
  status(home, session, until, undefined, { mode: "task", task: item(task) })
const send = (home: Home, session: string, args: Args, as: string): Step => ({
  step: "call",
  home,
  session,
  tool: "interlink",
  args,
  as,
})
const task = (to: Home, session: string, prompt: string): Args => ({
  kind: "task",
  service: service(to),
  sessionID: at(session),
  prompt,
})

const smoke: Plan = {
  case: "K-H-SMOKE",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.holder" },
    { step: "session", home: "b", as: "b.queue" },
    {
      step: "reply",
      home: "b",
      to: "Fixture task",
      with: { tool: "interlink", args: { kind: "return", task: item("task"), prompt: "Fixture return" }, as: "return" },
    },
    { step: "reply", home: "a", to: "Fixture return", with: { text: "Fixture return read" } },
    send("a", "a.caller", task("b", "b.holder", "Fixture task"), "task"),
    { step: "settle", home: "b", session: "b.holder" },
    { step: "settle", home: "a", session: "a.caller" },
    { step: "reply", home: "b", to: "Fixture message", with: { text: "Fixture message read" } },
    send(
      "a",
      "a.caller",
      { kind: "message", service: service("b"), sessionID: at("b.holder"), prompt: "Fixture message" },
      "message",
    ),
    { step: "settle", home: "b", session: "b.holder" },
    { step: "reply", home: "b", to: "Fixture start", with: { text: "Fixture start read" } },
    send(
      "a",
      "a.caller",
      {
        kind: "task",
        service: service("b"),
        target_project: { fact: "b.project" },
        agent: "fixture",
        prompt: "Fixture start",
      },
      "start",
    ),
    record("a", "a.caller", "start", { delivery: "accepted" }),
    { step: "reply", home: "b", to: "Fixture busy", with: { text: "Fixture busy done" }, hold: true },
    send("a", "a.caller", task("b", "b.queue", "Fixture busy"), "busy"),
    send("a", "a.caller", { ...task("b", "b.queue", "Fixture queued"), delivery: "queue" }, "queued"),
    record("a", "a.caller", "queued", { delivery: "accepted" }),
    send("a", "a.caller", { cancel: item("queued") }, "cancel"),
    { step: "unhold", home: "b", to: "Fixture busy" },
    { step: "settle", home: "b", session: "b.queue" },
    record("a", "a.caller", "queued", { task: "cancelled" }),
    { step: "call", home: "a", session: "a.caller", tool: "session_status", args: { mode: "peers" }, as: "a.linked" },
    { step: "call", home: "b", session: "b.holder", tool: "session_status", args: { mode: "peers" }, as: "b.linked" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
    { step: "stop", home: "b" },
    { step: "helper", home: "b", action: "retire", as: "retirement" },
    { step: "start", home: "b" },
    peers("b", "b.holder", { completion: "done" }, "b.retired"),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes:
    "CP-ocp-115's smoke rows in K's order. A wake whose text the plan does not name (a K notice) is the harness's to answer.",
}

const collector: Plan = {
  case: "K-T-COLLECTOR",
  setup: {},
  steps: [],
  judgedOn: "K-H-SMOKE",
  notes: "Judged on K-H-SMOKE's metadata and rows, the corpus H-COLLECTOR-EXPORT exports.",
}

/** NH1 (d): A's first K-aware boot after a fresh enrolment, with K's branch at `k.branch.after-storage`. */
const held: Plan = {
  case: "K-FI-NH1 (d) held",
  setup: { a: { state: "enrolled-stopped" }, b: linked },
  steps: [
    { step: "session", home: "b", as: "b.holder" },
    { step: "start", home: "a", boot: { cuts: [{ cut: "k.branch.after-storage", action: "hold", fire: "once" }] } },
    { step: "reached", home: "a", cut: "k.branch.after-storage" },
    // Native is up while K's branch is held: a session and its status answer now.
    { step: "session", home: "a", as: "a.caller" },
    { step: "call", home: "a", session: "a.caller", tool: "session_status", args: {}, as: "held.own" },
    send("a", "a.caller", task("b", "b.holder", "Fixture held"), "held.send"),
    { step: "release", home: "a", cut: "k.branch.after-storage" },
    status("a", "a.caller", { links: "on" }, "linked.own"),
    { step: "reply", home: "b", to: "Fixture after", with: { text: "Fixture after read" } },
    send("a", "a.caller", task("b", "b.holder", "Fixture after"), "after"),
    { step: "settle", home: "b", session: "b.holder" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
}

/**
 * NH1 (d), recovered: A's first K-aware boot with K's branch failing at `k.branch.after-storage`, set to fail every
 * time. K is already `stored` there, so peer resume's one rerun starts past it: one failure, then K links.
 */
const recovered: Plan = {
  case: "K-FI-NH1 (d) recovered",
  setup: { a: { state: "enrolled-stopped" }, b: linked },
  steps: [
    { step: "session", home: "b", as: "b.holder" },
    { step: "start", home: "a", boot: { cuts: [{ cut: "k.branch.after-storage", action: "fail", fire: "every" }] } },
    {
      step: "fact",
      name: "a.storage.failed",
      what: "how many times A's child carried out the fail action at k.branch.after-storage, counted once peer resume's rerun has run: 1",
    },
    { step: "session", home: "a", as: "a.caller" },
    status("a", "a.caller", { links: "on" }, "recovered.own"),
    { step: "reply", home: "b", to: "Fixture recovered", with: { text: "Fixture recovered read" } },
    send("a", "a.caller", task("b", "b.holder", "Fixture recovered"), "recovered"),
    { step: "settle", home: "b", session: "b.holder" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "K reruns the failed step once (K-FI-NH1 (d)); the rerun skips the storage block, so `every` at this cut fails only the first attempt (`plan-cuts.test.ts`).",
}

/**
 * NH1 (d), failing: A's first K-aware boot with K's branch failing at `k.branch.after-prepass` on every attempt. Not
 * `k.branch.after-storage`: K is already `stored` there, so peer resume's one rerun starts past it and links.
 */
const failed: Plan = {
  case: "K-FI-NH1 (d) failed",
  setup: { a: { state: "enrolled-stopped" }, b: linked },
  steps: [
    { step: "session", home: "b", as: "b.holder" },
    { step: "start", home: "a", boot: { cuts: [{ cut: "k.branch.after-prepass", action: "fail", fire: "every" }] } },
    {
      step: "fact",
      name: "a.prepass.failed",
      what: "how many times A's child carried out the fail action at k.branch.after-prepass, counted once peer resume's rerun has run: 2",
    },
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "a", as: "a.local" },
    status("a", "a.caller", { links: "failed" }, "failed.own"),
    send("a", "a.caller", task("b", "b.holder", "Fixture refused"), "failed.send"),
    { step: "reply", home: "a", to: "Fixture local", with: { text: "Fixture local read" } },
    send("a", "a.caller", { kind: "task", sessionID: at("a.local"), prompt: "Fixture local" }, "local"),
    { step: "settle", home: "a", session: "a.local" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "K reruns the failed step once before the status line (K-FI-NH1 (d)); `every` at the prepass's cut fails both attempts, the branch's and the rerun's (`plan-cuts.test.ts`).",
}

/** NH12 (c) and its control share their first part: B's task held at A, then A restarted with its listener off. */
const offWithInbound = (settings: KTestControls["settings"]): readonly Step[] => [
  { step: "session", home: "a", as: "a.holder" },
  { step: "session", home: "b", as: "b.caller" },
  { step: "reply", home: "a", to: "Fixture inbound", with: { text: "Fixture inbound read" } },
  send("b", "b.caller", task("a", "a.holder", "Fixture inbound"), "inbound"),
  { step: "settle", home: "a", session: "a.holder" },
  { step: "stop", home: "a" },
  { step: "start", home: "a", boot: { listenerOff: true, settings } },
  status("a", "a.holder", { links: "links-off" }, "off.own"),
]
const CHECK = { peer: { openCheckMs: 5_000, sampleAgeMs: 5_000 } }

const ended: Plan = {
  case: "K-FI-NH12 (c)",
  setup: { a: linked, b: linked },
  steps: [
    ...offWithInbound(CHECK),
    { step: "stop", home: "b" },
    { step: "helper", home: "b", action: "retire", as: "retirement" },
    { step: "reply", home: "a", to: "was cancelled", with: { text: "Fixture cancel read" } },
    peers("a", "a.holder", { scopes: "ended" }, "a.peers"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes: "With A's links off, only A's own reading of the store (the open-relationship check) can end the scope.",
}

const kept: Plan = {
  case: "K-FI-NH12 (c) control",
  setup: { a: linked, b: linked },
  steps: [
    ...offWithInbound(CHECK),
    { step: "elapse", ms: 30_000, why: "six of the shortened check periods, with nothing ended" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
}

/** NH12 (f) with (d): work done at A while its links are off, taken once at its next linked boot (one item each). */
const deferred: Plan = {
  case: "K-FI-NH12 (f)",
  setup: { a: linked, b: { state: "linked", boot: { settings: { peer: { retryEveryMs: 2_000 } } } } },
  steps: [
    { step: "session", home: "a", as: "a.h1" },
    { step: "session", home: "a", as: "a.h2" },
    { step: "session", home: "b", as: "b.caller" },
    { step: "reply", home: "a", to: "Fixture first", with: { text: "Fixture first read" } },
    { step: "reply", home: "a", to: "Fixture second", with: { text: "Fixture second read" } },
    send("b", "b.caller", task("a", "a.h1", "Fixture first"), "t1"),
    send("b", "b.caller", task("a", "a.h2", "Fixture second"), "t2"),
    { step: "settle", home: "a", session: "a.h1" },
    { step: "settle", home: "a", session: "a.h2" },
    { step: "stop", home: "a" },
    { step: "start", home: "a", boot: { listenerOff: true } },
    status("a", "a.h1", { links: "links-off" }, "off.own"),
    send("b", "b.caller", task("a", "a.h1", "Fixture late"), "t3"),
    send("a", "a.h1", { kind: "return", task: item("t1"), prompt: "Fixture back" }, "r1"),
    // The user's Stop closes every task the stopped session holds (native `captureStop`): a.h2 is kept busy for it.
    { step: "reply", home: "a", to: "Fixture busy", with: { text: "Fixture busy done" }, hold: true },
    { step: "prompt", home: "a", session: "a.h2", text: "Fixture busy" },
    { step: "stop-session", home: "a", session: "a.h2" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a.off" },
    { step: "reply", home: "b", to: "Fixture back", with: { text: "Fixture back read" } },
    // B is t2's caller on another service, and t2's close reaches it in one of two designed orders (K 4.4, 5.3), as
    // K-CTL-6's does at A. A's relink gives B a new contact for A (a new boot, or `address-changed` on A's new port),
    // so a reconcile round may answer t2 from A's stored Stop before A's report lands: the round's notice ("Reconciled
    // with <A> ...", "Task <t2> was stopped there ...") wakes b.caller and the report then arrives passive, about an
    // earlier state (`peer/merge.ts:295-300`). Otherwise the report wakes it: "Task <t2> was stopped on <A>"
    // (`InterlinkText.peer.closed`; a Stop stores no reason). Exactly one of the two wakes b.caller, and "was stopped"
    // is in both; "was stopped by the user" is native's notice to a local caller. t1's return wakes b.caller in either
    // order: a round writes no line for t1, since A answers it returned with its return pending or delivered, which
    // the merge keeps (`peer/merge.ts:328-331`).
    { step: "reply", home: "b", to: "was stopped", with: { text: "Fixture stop read" } },
    { step: "reply", home: "a", to: "Fixture late", with: { text: "Fixture late read" } },
    { step: "start", home: "a" },
    status("a", "a.h1", { links: "on" }),
    record("b", "b.caller", "t1", { task: "returned" }),
    record("b", "b.caller", "t2", { task: "stopped" }),
    record("b", "b.caller", "t3", { delivery: "accepted" }),
    { step: "settle", home: "a", session: "a.h1" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes:
    "B retries every 2 s, so its task sent while A was off is taken soon after A links. B's caller is woken twice, once by t1's return and once by t2's close, in either order and possibly in one turn; t2's close is A's report or a reconcile round's notice, whichever lands first (the verdict names which), and the other, if any, is passive.",
}

/**
 * NH7, BARRIER and H2a: B's task decided at A while the helper retires B (never a live retirement of A itself). N's
 * guard is held from A's validity read to its commit or rollback (`network/store.ts:1767-1774`), and the helper's
 * publication is one try at that guard, answering busy while anything holds it (`:1186-1191`, `:1001-1004`): it never
 * waits for it.
 */
const commit: Plan = {
  case: "K-FI-NH7 / BARRIER / H2a: commit",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.holder" },
    { step: "session", home: "b", as: "b.caller" },
    { step: "reply", home: "a", to: "Fixture barrier", with: { text: "Fixture barrier read" } },
    { step: "reply", home: "a", to: "was cancelled", with: { text: "Fixture cancel read" } },
    { step: "arm", home: "a", cut: { cut: "k.tx.before-commit", action: "hold", fire: "once" } },
    // The decision's admission follows its commit (`peer/receive.ts:656-661`): reaching it witnesses the commit.
    { step: "arm", home: "a", cut: { cut: "il.admit.after-enqueue", action: "hold", fire: "once" } },
    send("b", "b.caller", task("a", "a.holder", "Fixture barrier"), "t"),
    { step: "reached", home: "a", cut: "k.tx.before-commit" },
    { step: "stop", home: "b" },
    { step: "helper", home: "b", action: "retire", as: "helper" },
    { step: "release", home: "a", cut: "k.tx.before-commit" },
    { step: "reached", home: "a", cut: "il.admit.after-enqueue" },
    { step: "helper", home: "b", action: "retire", as: "helper.retried" },
    { step: "release", home: "a", cut: "il.admit.after-enqueue" },
    peers("a", "a.holder", { scopes: "ended" }, "a.peers"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "A is idle when the cuts are armed, so its first transaction is B's task's decision and its first admission that task's. The helper runs once under the held decision and must answer busy; it runs again after the decision's admission is reached, so after its commit, and must retire B.",
}

const interrupt: Plan = {
  case: "K-FI-NH7 / BARRIER / H2a: interrupt",
  setup: {
    a: { state: "linked", boot: { settings: { peer: { openCheckMs: 5_000 } } } },
    // No retry step: B's first retry comes after `retryEveryMs` (`peer/scope.ts:297`), not the default 10 s.
    b: { state: "linked", boot: { settings: { peer: { retrySteps: [], retryEveryMs: 600_000 } } } },
  },
  steps: [
    { step: "session", home: "a", as: "a.holder" },
    { step: "session", home: "b", as: "b.caller" },
    // A task first, which A's holder keeps open: A holds the relationship before the interrupted decision, and its
    // open-relationship check (every 5 s here) reads B's retirement live, as on the commit side. A message would leave
    // nothing open once read, and with B stopped no hint reaches A (K-FI-H2d), so A would never learn the end.
    { step: "reply", home: "a", to: "Fixture warm", with: { text: "Fixture warm read" } },
    send("b", "b.caller", task("a", "a.holder", "Fixture warm"), "warm"),
    { step: "settle", home: "a", session: "a.holder" },
    { step: "reply", home: "a", to: "was cancelled", with: { text: "Fixture cancel read" } },
    { step: "arm", home: "a", cut: { cut: "k.tx.before-commit", action: "interrupt", fire: "once" } },
    send("b", "b.caller", task("a", "a.holder", "Fixture interrupted"), "t"),
    { step: "reached", home: "a", cut: "k.tx.before-commit" },
    { step: "stop", home: "b" },
    { step: "helper", home: "b", action: "retire", as: "helper" },
    peers("a", "a.holder", { scopes: "ended" }, "a.peers"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "B has no retry step and retries only after ten minutes, and is stopped first, so the interrupted task is sent exactly once and never decided again. A's first transaction after the arm is that decision: its check's reread takes no transaction.",
}

/** S83: A leaves while B is stopped (unreachable); B learns of the end only at its own boot. */
const leave: Plan = {
  case: "K-FI-S83",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.holder" },
    { step: "reply", home: "b", to: "Fixture leave", with: { text: "Fixture leave read" } },
    send("a", "a.caller", task("b", "b.holder", "Fixture leave"), "t"),
    { step: "settle", home: "b", session: "b.holder" },
    record("a", "a.caller", "t", { delivery: "accepted" }),
    { step: "stop", home: "a" },
    { step: "stop", home: "b" },
    { step: "helper", home: "a", action: "retire", as: "retirement" },
    { step: "read", home: "b", as: "b.before" },
    { step: "reply", home: "a", to: "is closed here", with: { text: "Fixture closed read" } },
    { step: "start", home: "a" },
    peers("a", "a.caller", { completion: "done" }, "a.peers"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
    { step: "reply", home: "b", to: "was cancelled", with: { text: "Fixture cancel read" } },
    { step: "start", home: "b" },
    peers("b", "b.holder", { scopes: "ended" }),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes: "The helper's retirement record alone is not K's completion: A's own line and rows are judged.",
}

/**
 * The copy step's N vault, for every copy plan: the copy shares the run's vault and its lock, as a user's copy of a
 * home folder does. The vault sits outside every home folder (CP-ocp-115 §2.2), and only the enrolment reference names
 * it, by absolute path, with the original's home folder. So an unenrolled copy's boot finds `home-mismatch` and its
 * links stay off before any lease is taken (`network/bootstrap.ts:66-96`); the helper's fresh enrolment adds it to the
 * same vault as a third home with its own ServiceID. The verdicts read the copy's links line as off whatever N's cause.
 * A separately vaulted copy would be a different case.
 */
const COPY_VAULT =
  "The copy shares the run's vault (outside every home folder) and its lock. Unenrolled, its boot finds home-mismatch and its links stay off before any lease; the helper's enrolment makes it a third home in the same vault, with its own ServiceID."
/**
 * The copy's holder notice when its enrolment ends an inherited task (`InterlinkText.notice.endedBy`, cause `copy`):
 * "Task <t> was closed: this home is a copy of another, ... and the task belongs to the home that accepted it." Only
 * the `peer` and `other` causes say "was cancelled"; the copy's caller notice (`outcome.copied`) says "belongs to the
 * home that made it".
 */
export const COPY_CLOSED = "the task belongs to the home that accepted it"

/** END-COPY-OWNER: a copy of the holder, enrolled afresh, beside the original that returns the task. */
const owner: Plan = {
  case: "K-FI-END-COPY-OWNER",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.holder" },
    { step: "reply", home: "b", to: "Fixture owner", with: { text: "Fixture owner read" } },
    send("a", "a.caller", task("b", "b.holder", "Fixture owner"), "t"),
    { step: "settle", home: "b", session: "b.holder" },
    record("a", "a.caller", "t", { delivery: "accepted" }),
    { step: "stop", home: "b" },
    { step: "copy", from: "b", to: "copy" },
    { step: "helper", home: "copy", action: "enroll", as: "enrolment" },
    { step: "start", home: "b" },
    // The copy's holder notice is the `copy` cause's (`InterlinkText.notice.endedBy`): "was closed", never "cancelled".
    { step: "reply", home: "copy", to: COPY_CLOSED, with: { text: "Fixture cancel read" } },
    { step: "start", home: "copy" },
    // The copy holds B's sessions under their own IDs.
    peers("copy", "b.holder", { scopes: "ended", cause: "copy" }),
    { step: "reply", home: "a", to: "Fixture owner back", with: { text: "Fixture owner back read" } },
    send("b", "b.holder", { kind: "return", task: item("t"), prompt: "Fixture owner back" }, "return"),
    record("a", "a.caller", "t", { task: "returned" }),
    { step: "settle", home: "a", session: "a.caller" },
    { step: "stop", home: "copy" },
    { step: "read", home: "copy", as: "copy" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes: `The copy is enrolled before its first start, so it never boots on the original's reference. ${COPY_VAULT}`,
}

/** NH10: a full copy of A, started before and after its fresh enrolment, with the original A running beside it. */
const copied: Plan = {
  case: "K-FI-NH10",
  setup: { a: { state: "linked", boot: { settings: { peer: { ordinaryPeriodMs: MINUTE } } } }, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.holder" },
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.caller" },
    { step: "session", home: "b", as: "b.holder" },
    { step: "reply", home: "a", to: "Fixture held", with: { text: "Fixture held read" } },
    send("b", "b.caller", task("a", "a.holder", "Fixture held"), "inbound"),
    { step: "settle", home: "a", session: "a.holder" },
    // A looks b.holder up while B is up, so its task there can be authorized while B is down. A sender's descriptor
    // cache is filled only by its own lookup, an accepted answer, or this query (`peer/tool.ts:382-412`,
    // `peer/status.ts:155-163`); an inbound item fills nothing. Without it the task is refused before any row.
    {
      step: "call",
      home: "a",
      session: "a.caller",
      tool: "session_status",
      args: { mode: "session", service: service("b"), sessionIDs: [at("b.holder")] },
      as: "b.holder.known",
    },
    // B down, so A's next item stays owed; its one-minute period is fixed when A writes it.
    { step: "stop", home: "b" },
    send("a", "a.caller", task("b", "b.holder", "Fixture owed"), "owed"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a.copied" },
    { step: "copy", from: "a", to: "copy" },
    // Both homes hold the owed item with its stored period, and K's expiry runs with links on or off: each tells its
    // own a.caller, with its own account of what held the item back.
    { step: "reply", home: "a", to: "was not delivered", with: { text: "Fixture expiry read" } },
    { step: "start", home: "a" },
    { step: "clock", as: "a.started" },
    { step: "reply", home: "copy", to: "was not delivered", with: { text: "Fixture expiry read" } },
    { step: "start", home: "copy" },
    { step: "clock", as: "copy.started" },
    status("copy", "a.holder", { links: "links-off" }, "copy.off.own"),
    peers("copy", "a.caller", { items: 0 }, undefined, 4 * MINUTE),
    {
      step: "notices",
      home: "copy",
      session: "a.caller",
      item: "owed",
      contains: "was not delivered",
      as: "copy.expiry",
    },
    {
      step: "notices",
      home: "copy",
      session: "a.caller",
      item: "owed",
      contains: "links to other services are off",
      as: "copy.expiry.off",
    },
    { step: "stop", home: "copy" },
    { step: "read", home: "copy", as: "copy.off" },
    peers("a", "a.caller", { items: 0 }, undefined, 4 * MINUTE),
    { step: "notices", home: "a", session: "a.caller", item: "owed", contains: "was not delivered", as: "a.expiry" },
    { step: "notices", home: "a", session: "a.caller", item: "owed", contains: "(last: ", as: "a.expiry.last" },
    {
      step: "notices",
      home: "a",
      session: "a.caller",
      item: "owed",
      contains: "links to other services are off",
      as: "a.expiry.off",
    },
    { step: "helper", home: "copy", action: "enroll", as: "enrolment" },
    { step: "reply", home: "copy", to: COPY_CLOSED, with: { text: "Fixture cancel read" } },
    { step: "start", home: "copy" },
    peers("copy", "a.holder", { scopes: "ended", cause: "copy" }),
    { step: "stop", home: "copy" },
    { step: "read", home: "copy", as: "copy" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes: `The owed item expires before the copy's enrolment, so its one-notice-per-session check and the uncertain/reserved 'may have reached' negative are tranche 2's. Both homes' expiry notices are armed: the original A's names its last attempt, the copy's its links being off. ${COPY_VAULT}`,
}

// --- Tranche 2 -------------------------------------------------------------------------------------------------------

const start = (to: Home, prompt: string): Args => ({
  kind: "task",
  service: service(to),
  target_project: { fact: `${to}.project` },
  agent: "fixture",
  prompt,
})
const message = (to: Home, session: string, prompt: string): Args => ({
  kind: "message",
  service: service(to),
  sessionID: at(session),
  prompt,
})
const own = (home: Home, session: string, until: Until, as?: string, within?: number) =>
  status(home, session, until, as, {}, within)
/** A call the session's scripted model makes in a turn the harness only starts, so the plan goes on while it runs. */
const inTurn = (home: Home, session: string, args: Args, as: string, cue: string): readonly Step[] => [
  { step: "reply", home, to: cue, with: { tool: "interlink", args, as } },
  { step: "prompt", home, session, text: cue },
]
/**
 * R-PENDING-START (tranche-2 research §2.1): `from`'s start to `to`, whose reservation commits at `to`, which then dies
 * at its finisher's authorization, before any session exists. `to` passes its `k.tx.before-commit` twice, the
 * reservation's decision and then the authorization, and runs no other K transaction between them (it holds no owed
 * item, and re-driving a waiting input takes none). The verdicts check the state this leaves; a run without it is
 * invalid, not passed.
 */
const pendingStart = (from: Home, caller: string, to: Home, prompt: string, as: string): readonly Step[] => [
  { step: "arm", home: to, cut: { cut: "k.tx.before-commit", action: "hold", fire: "once" } },
  ...inTurn(from, caller, start(to, prompt), as, `Fixture begin ${as}`),
  { step: "reached", home: to, cut: "k.tx.before-commit" },
  { step: "arm", home: to, cut: { cut: "k.tx.before-commit", action: "kill", fire: "once" } },
  { step: "release", home: to, cut: "k.tx.before-commit" },
  { step: "killed", home: to, cut: "k.tx.before-commit" },
  { step: "settle", home: from, session: caller },
]
const swept = (home: Home, session: string, as?: string) => peers(home, session, { scopes: "ended" }, as)

/**
 * K-H-RETRY: the pending shape of a cancel, live. N's registry guard is held across A's cancel, so its inline claim
 * reads busy and the item stays owed; the tool answers with the pending acknowledgement. The worker's own claims read
 * busy on K's reread steps while the guard is held; after its release the next step claims and the cancel lands, with
 * B's receipt and A's separate notice as in the inline case. A's minute check is set to ten minutes, so nothing but
 * the busy backoff can wake A's worker for the cancel.
 */
const queuedAtB: readonly Step[] = [
  { step: "session", home: "a", as: "a.caller" },
  { step: "session", home: "b", as: "b.queue" },
  { step: "reply", home: "b", to: "Fixture retry busy", with: { text: "Fixture retry busy done" }, hold: true },
  send("a", "a.caller", task("b", "b.queue", "Fixture retry busy"), "busy"),
  send("a", "a.caller", { ...task("b", "b.queue", "Fixture retry queued"), delivery: "queue" }, "queued"),
  record("a", "a.caller", "queued", { delivery: "accepted" }),
]
const retryEnd: readonly Step[] = [
  {
    step: "notice",
    home: "a",
    session: "a.caller",
    item: "queued",
    contains: "Cancel of",
    within: 30_000,
    as: "cancel.notice",
  },
  { step: "unhold", home: "b", to: "Fixture retry busy" },
  { step: "settle", home: "b", session: "b.queue" },
  record("a", "a.caller", "queued", { task: "cancelled" }),
  { step: "stop", home: "a" },
  { step: "read", home: "a", as: "a" },
  { step: "stop", home: "b" },
  { step: "read", home: "b", as: "b" },
]
const RETRY_SETUP = {
  a: { state: "linked", boot: { settings: { peer: { openCheckMs: 10 * MINUTE } } } },
  b: linked,
} as const

const retry: Plan = {
  case: "K-H-RETRY",
  setup: RETRY_SETUP,
  steps: [
    ...queuedAtB,
    { step: "store-hold", as: "guard" },
    send("a", "a.caller", { cancel: item("queued") }, "cancel"),
    {
      step: "elapse",
      ms: 4_000,
      why: "the worker's own claims of the cancel read busy on K's reread steps (1 s, 2 s)",
    },
    { step: "store-release", as: "guard" },
    ...retryEnd,
  ],
  notes:
    "The cancel step takes A's exact pending acknowledgement while the guard and B's reply are held; then the guard is released; then the separate accepted notice and the stopped receipts; then B is unheld. The bound is read from the released-guard receipt to the landed attempt's claim time in A's stopped snapshot (`verdicts.ts`, RETRY_SLACK_MS).",
}

const retryInline: Plan = {
  case: "K-H-RETRY control",
  setup: RETRY_SETUP,
  steps: [...queuedAtB, send("a", "a.caller", { cancel: item("queued") }, "cancel"), ...retryEnd],
  notes: "No holder: the inline claim takes the cancel at once (the inline shape K-H-SMOKE sampled).",
}

/**
 * K-H-PASSIVE: a retried accepted delivery's passive stored notice (`dispatch.ts:612-616`, written by `tell` as a
 * native `notice` row, `notice` `delivery`, `wake` false). Its first claim commits (attempt 1) and is held at
 * `k.claim.after-commit`; N's guard is taken; released, N's pre-send sample reads busy and answers `notSent` before any
 * byte (`transport.ts:891-892`); the guard is released and the worker's retry (attempt 2, K's first retry step) is
 * accepted. The control's first attempt is accepted: no passive notice.
 */
const passive = (held: boolean): Plan => ({
  case: held ? "K-H-PASSIVE" : "K-H-PASSIVE control",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.r" },
    { step: "reply", home: "b", to: "Fixture passive note", with: { text: "Fixture passive note read" } },
    ...(held
      ? [{ step: "arm", home: "a", cut: { cut: "k.claim.after-commit", action: "hold", fire: "once" } } as Step]
      : []),
    ...inTurn("a", "a.caller", message("b", "b.r", "Fixture passive note"), "note", "Fixture begin note"),
    ...(held
      ? ([
          { step: "reached", home: "a", cut: "k.claim.after-commit" },
          { step: "store-hold", as: "guard" },
          { step: "release", home: "a", cut: "k.claim.after-commit" },
        ] as Step[])
      : []),
    { step: "settle", home: "a", session: "a.caller" },
    ...(held
      ? ([
          { step: "store-release", as: "guard" },
          {
            step: "notice",
            home: "a",
            session: "a.caller",
            item: "note",
            contains: "was delivered to",
            within: 45_000,
            as: "delivered",
          },
        ] as Step[])
      : []),
    { step: "settle", home: "b", session: "b.r" },
    {
      step: "notices",
      home: "a",
      session: "a.caller",
      item: "note",
      contains: "was delivered to",
      as: "delivered.count",
    },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes:
    "Read point: A's stopped snapshot, the native row (`localRows`) with kind `notice`, `notice` `delivery`, `task` = the message's ID and `wake` false, which the message's outbox row names in `told`; CP-ocp-115's collector corpus takes it from here.",
})
const passiveHeld = passive(true)
const passiveFirst = passive(false)

/** S72: an accepted message waiting and a reserved start at B, A's retirement persisted while B was down. */
const S72_B = { state: "linked", boot: { settings: { peer: { sampleAgeMs: -1 } } } } as const
const waitingAtB: readonly Step[] = [
  { step: "session", home: "a", as: "a.caller" },
  { step: "session", home: "b", as: "b.r" },
  send("a", "a.caller", message("b", "b.r", "Fixture S72 message"), "m"),
]
const S72_NOTE =
  "At B every sample is stale (`sampleAgeMs: -1`, the guard's test being now - at > sampleAgeMs), so the accepted message waits, pending. No reply is armed at B for the message or the start until the plan says, so any turn there fails the run."

const s72: Plan = {
  case: "K-FI-S72",
  setup: { a: linked, b: S72_B },
  steps: [
    ...waitingAtB,
    ...pendingStart("a", "a.caller", "b", "Fixture S72 start", "s"),
    { step: "read", home: "b", as: "b.before" },
    { step: "stop", home: "a" },
    { step: "helper", home: "a", action: "retire", as: "retirement" },
    { step: "start", home: "b" },
    { step: "session", home: "b", as: "b.view" },
    swept("b", "b.view"),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes: `${S72_NOTE} B restarts with defaults: its worker's reread applies the end before anything waiting is admitted or prepared (F3).`,
}

/**
 * S72 fenced needs B, live, to read A's end. A waiting input's guard asks for one reread and the worker's reread then
 * clears its key (`peer/inputs.ts:148-149`, `worker.ts:317-324`). An open inbound task in the same scope (it waits
 * too) arms B's open-relationship check, every 5 s here. Since slice 8's waiting-input fix the waiting message arms it
 * as well (`worker.ts`'s `openScopes`); T stays, so the verdict on T stands.
 */
const S72_FENCED_B = {
  state: "linked",
  boot: { settings: { peer: { sampleAgeMs: -1, openCheckMs: 5_000 } } },
} as const
const s72Fenced: Plan = {
  case: "K-FI-S72 fenced",
  setup: { a: linked, b: S72_FENCED_B },
  steps: [
    ...waitingAtB,
    { step: "session", home: "b", as: "b.h" },
    send("a", "a.caller", task("b", "b.h", "Fixture S72 task"), "t"),
    { step: "arm", home: "b", cut: { cut: "k.end.after-fence", action: "kill", fire: "once" } },
    { step: "stop", home: "a" },
    { step: "helper", home: "a", action: "retire", as: "retirement" },
    { step: "killed", home: "b", cut: "k.end.after-fence" },
    { step: "read", home: "b", as: "b.fenced" },
    { step: "start", home: "b" },
    { step: "session", home: "b", as: "b.view" },
    swept("b", "b.view"),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes: `${S72_NOTE} The open inbound task T, waiting like the message, arms B's open-relationship check (5 s); after A's retirement the check's reread reads the end and commits the fence, and B dies there, before the sweep; its next boot sweeps the ended scope before \`classified\` (\`classify\`'s \`sweepEnded\`): the message withdrawn, T withdrawn and cancelled. No reply is armed for T either.`,
}

const s72Kept: Plan = {
  case: "K-FI-S72 control",
  setup: { a: linked, b: S72_B },
  steps: [
    ...waitingAtB,
    ...pendingStart("a", "a.caller", "b", "Fixture S72 start", "s"),
    { step: "read", home: "b", as: "b.before" },
    { step: "reply", home: "b", to: "Fixture S72 message", with: { text: "Fixture S72 message read" } },
    { step: "reply", home: "b", to: "Fixture S72 start", with: { text: "Fixture S72 start read" } },
    { step: "start", home: "b" },
    { step: "settle", home: "b", session: "b.r" },
    record("a", "a.caller", "s", { delivery: "accepted" }),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes: `${S72_NOTE} No retirement: B restarts with defaults, admits the message and prepares the start; the start's session title is the harness's to answer.`,
}

/**
 * S74: a native first preparation held past K's shortened `bootStageMs`, with a peer start pending at the same boot.
 * Native's stage prepares its rows one after another (`il/lifecycle.ts:612-631`: starts with no session first, then
 * each recipient's), and a first prompt waits on the prompt hooks (`il/send.ts:601-612`). So which start the stage holds
 * depends on whether K is `classified` when the stage reaches the peer start: if it is, the guard lets the stage
 * prepare it, and the stage holds there. K's branch is therefore held at its prepass's cut until the stage has passed
 * the peer start, below `classified`, and is holding the native start's first prompt; after the release the worker
 * prepares the peer start beside it, in its own fiber (`peer/receive.ts:918-931`).
 */
const SLOW = 20_000
const s74: Plan = {
  case: "K-FI-S74",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.caller" },
    ...pendingStart("b", "b.caller", "a", "Fixture S74 peer", "peer"),
    // A boot on which K's branch fails every time, so nothing prepares the peer start, while a native local start is
    // made and held in the slow hook; the stop leaves it reserved, its first prompt not admitted.
    {
      step: "start",
      home: "a",
      boot: { cuts: [{ cut: "k.branch.after-prepass", action: "fail", fire: "every" }], slowPromptMs: SLOW },
    },
    ...inTurn(
      "a",
      "a.caller",
      { kind: "task", target_project: { fact: "a.project" }, agent: "fixture", prompt: "Fixture S74 local" },
      "local",
      "Fixture begin local",
    ),
    { step: "elapse", ms: 3_000, why: "the local start's first prompt is held in the fixture's hook" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a.before" },
    { step: "reply", home: "a", to: "Fixture S74 local", with: { text: "Fixture S74 local read" } },
    { step: "reply", home: "a", to: "Fixture S74 peer", with: { text: "Fixture S74 peer read" } },
    {
      step: "start",
      home: "a",
      boot: {
        cuts: [{ cut: "k.branch.after-prepass", action: "hold", fire: "once" }],
        settings: { bootStageMs: 1_000 },
        slowPromptMs: SLOW,
      },
    },
    { step: "reached", home: "a", cut: "k.branch.after-prepass" },
    {
      step: "elapse",
      ms: 3_000,
      why: "below classified the stage passes the peer start and holds the native start's first prompt in the hook",
    },
    { step: "probe", home: "a", prompt: "Fixture S74 local", as: "local.held" },
    { step: "probe", home: "a", item: "peer", as: "peer.held" },
    { step: "clock", as: "release" },
    { step: "release", home: "a", cut: "k.branch.after-prepass" },
    { step: "session", home: "a", as: "a.view" },
    own("a", "a.view", { links: "on" }, "linked.own"),
    { step: "clock", as: "linked.at" },
    // The witness of S74's claim: the peer start's session, read first, then the native start's prompt, read still
    // held, so the session was made before that prompt landed. K's worker prepares the peer start beside the resume, so
    // the reading waits a moment after linking; the native prompt stays held until SLOW after it entered the hook.
    { step: "elapse", ms: 2_000, why: "the worker's preparation runs beside K's resume; its session is made at once" },
    { step: "probe", home: "a", item: "peer", as: "peer.linked" },
    { step: "probe", home: "a", prompt: "Fixture S74 local", as: "local.linked" },
    { step: "elapse", ms: SLOW + 5_000, why: "both held first prompts land" },
    { step: "probe", home: "a", prompt: "Fixture S74 local", as: "local.after" },
    { step: "probe", home: "a", item: "peer", as: "peer.after" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "CP-ocp-115 chooses the slow native preparation (a fixture prompt hook); every first prompt on those boots waits in it, the peer start's included. The second boot holds K's branch at its prepass's cut until the stage holds the native start (an unheld branch races the stage, and when it wins the stage prepares the peer start first and holds there). Shutdown during both stays at its D test (LS-M02). The start sessions' titles are the harness's to answer.",
}

/** S75: a close committed before a crash, its report due; a remote send before `linked` refused, then made. */
const s75: Plan = {
  case: "K-FI-S75",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "a", as: "a.r" },
    { step: "session", home: "b", as: "b.h" },
    { step: "session", home: "b", as: "b.s" },
    { step: "reply", home: "b", to: "Fixture S75 task", with: { text: "Fixture S75 task read" }, hold: true },
    send("a", "a.caller", task("b", "b.h", "Fixture S75 task"), "t"),
    { step: "arm", home: "b", cut: { cut: "k.report.before-write", action: "kill", fire: "once" } },
    // The user's Stop closes T natively (and marks its report due); B dies before K writes the report.
    { step: "stop-session", home: "b", session: "b.h" },
    { step: "killed", home: "b", cut: "k.report.before-write" },
    { step: "start", home: "b", boot: { cuts: [{ cut: "k.resume.before-gate", action: "hold", fire: "once" }] } },
    { step: "reached", home: "b", cut: "k.resume.before-gate" },
    send("b", "b.s", message("a", "a.r", "Fixture S75 note"), "pre"),
    // The witness that the report was committed before linked, while the resume gate holds: B's own `peers` lists each
    // owed outbox item by its full ID (`peer/status.ts:252-260`), and its reads wait on the database's one connection
    // permit, which a write's transaction holds to its commit (`database/sqlite.ts:158-172`), so it lists only
    // committed rows. The report is B's only outbox item (the refused send wrote none). Not the report's
    // `time_created`: that is sampled before `k.report.before-write` and its transaction (`peer/outbox.ts:226-259`).
    peers("b", "b.s", { items: 1 }, "b.held.peers", 30_000),
    { step: "clock", as: "b.release.at" },
    { step: "release", home: "b", cut: "k.resume.before-gate" },
    own("b", "b.s", { links: "on" }),
    record("a", "a.caller", "t", { task: "stopped" }),
    { step: "reply", home: "a", to: "Fixture S75 note", with: { text: "Fixture S75 note read" } },
    send("b", "b.s", message("a", "a.r", "Fixture S75 note"), "post"),
    { step: "settle", home: "a", session: "a.r" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "K's row has the stage close the row; here the close commits before the crash with its report due, K's own alternative ('marked, or found by the backstop'). A's notice for the stopped task is the harness's to answer.",
}

/** RK2c: a native wake owed at boot (a local message killed after its enqueue) beside K's failing branch. */
const wakeAtBoot: readonly Step[] = [
  { step: "session", home: "a", as: "a.x" },
  { step: "session", home: "a", as: "a.y" },
  { step: "arm", home: "a", cut: { cut: "il.admit.after-enqueue", action: "kill", fire: "once" } },
  ...inTurn("a", "a.x", { kind: "message", sessionID: at("a.y"), prompt: "Fixture RK2c wake" }, "wake", "Fixture go"),
  { step: "killed", home: "a", cut: "il.admit.after-enqueue" },
  { step: "reply", home: "a", to: "Fixture RK2c wake", with: { text: "Fixture RK2c wake read" } },
]
const rk2c = (name: CaseName, cut: Cut, links: Until, as: string, extra: readonly Step[] = []): Plan => ({
  case: name,
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "b", as: "b.holder" },
    ...wakeAtBoot,
    { step: "start", home: "a", boot: { cuts: [cut] } },
    { step: "settle", home: "a", session: "a.y" },
    own("a", "a.x", links, as),
    ...extra,
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "The wake is native's: the stage's reconcile settles the killed message and afterRecovery wakes a.y. The harness records each boot cut's hits at the stop as `<home>.<cut>.<action>`.",
})
const rk2cOnce = rk2c(
  "K-FI-RK2c",
  { cut: "k.branch.after-prepass", action: "fail", fire: "once" },
  { links: "on" },
  "linked.own",
)
const rk2cEvery = rk2c(
  "K-FI-RK2c every",
  { cut: "k.branch.after-prepass", action: "fail", fire: "every" },
  { links: "failed" },
  "failed.own",
)
const rk2cResume = rk2c(
  "K-FI-RK2c resume step",
  { cut: "k.resume.before-gate", action: "fail", fire: "once" },
  { links: "links-off" },
  "off.own",
  [send("a", "a.x", task("b", "b.holder", "Fixture RK2c refused"), "send")],
)
const rk2cShutdown: Plan = {
  case: "K-FI-RK2c shutdown",
  setup: { a: linked, b: linked },
  steps: [
    ...wakeAtBoot,
    { step: "start", home: "a", boot: { cuts: [{ cut: "k.branch.after-prepass", action: "hold", fire: "once" }] } },
    { step: "reached", home: "a", cut: "k.branch.after-prepass" },
    { step: "settle", home: "a", session: "a.y" },
    { step: "stop", home: "a", whileHeld: true },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "The stop with K's branch held interrupts both halves; the harness records `a.stop` as `graceful` when the process exits within its graceful bound, `forced` otherwise.",
}

/**
 * R1M1's restart side: B's restart gives it a new contact, which A's minute check samples and marks one round for.
 * N binds port 0 (`network/transport.ts:741-758`), so a live restart changes B's endpoint and incarnation together;
 * the same-endpoint, new-incarnation isolation stays at the D level (`peer/contact.test.ts`), a named 1a limit.
 */
const R1M1_A = { state: "linked", boot: { settings: { peer: { openCheckMs: 5_000 } } } } as const
const R1M1_B = {
  state: "linked",
  boot: { settings: { peer: { settlementPeriodMs: 20_000, restartGraceMs: 0 } } },
} as const
const heldTask = (name: string): readonly Step[] => [
  { step: "session", home: "a", as: "a.caller" },
  { step: "session", home: "b", as: "b.h" },
  { step: "reply", home: "b", to: `Fixture ${name} task`, with: { text: `Fixture ${name} task read` } },
  send("a", "a.caller", task("b", "b.h", `Fixture ${name} task`), "t"),
  { step: "settle", home: "b", session: "b.h" },
  record("a", "a.caller", "t", { delivery: "accepted" }),
]
const told: readonly Step[] = [
  {
    step: "notice",
    home: "a",
    session: "a.caller",
    item: "t",
    contains: "but its return was not delivered",
    within: MINUTE,
    as: "told",
  },
  record("a", "a.caller", "t", { task: "returned" }),
  { step: "elapse", ms: 15_000, why: "three more check periods: no second round" },
  {
    step: "notices",
    home: "a",
    session: "a.caller",
    item: "t",
    contains: "but its return was not delivered",
    as: "told.count",
  },
  { step: "stop", home: "a" },
  { step: "read", home: "a", as: "a" },
  { step: "stop", home: "b" },
  { step: "read", home: "b", as: "b" },
]
const r1m1: Plan = {
  case: "K-FI-R1M1 restart",
  setup: { a: R1M1_A, b: R1M1_B },
  steps: [
    ...heldTask("R1M1"),
    { step: "endpoint", home: "b", as: "b.endpoint.before" },
    { step: "n-off", home: "b", as: "b.off" },
    own("b", "b.h", { links: "links-off" }),
    send("b", "b.h", { kind: "return", task: item("t"), prompt: "Fixture R1M1 back" }, "back"),
    { step: "elapse", ms: 25_000, why: "B's return, written owed while its links are off, expires at B (20 s)" },
    { step: "stop", home: "b" },
    { step: "start", home: "b" },
    { step: "endpoint", home: "b", as: "b.endpoint.after" },
    ...told,
  ],
  notes:
    "A runs and stays linked throughout, so its own resume never marks a round: only B's new contact, seen by A's minute sample (`worker.ts:173-176`, compared by `contactChanged`), does. The credit is the ordinary new contact, a new endpoint with a new incarnation, both endpoints witnessed; A's sampled contact has no read surface in 1a, so its one round is the evidence that A saw the change. B's expiry notice to its holder is the harness's to answer.",
}

const r1m1NoCandidate: Plan = {
  case: "K-FI-R1M1 no candidate",
  setup: { a: R1M1_A, b: R1M1_B },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.r" },
    { step: "reply", home: "b", to: "Fixture R1M1 note", with: { text: "Fixture R1M1 note read" } },
    send("a", "a.caller", message("b", "b.r", "Fixture R1M1 note"), "note"),
    { step: "settle", home: "b", session: "b.r" },
    { step: "endpoint", home: "b", as: "b.endpoint.before" },
    { step: "stop", home: "b" },
    { step: "start", home: "b" },
    { step: "endpoint", home: "b", as: "b.endpoint.after" },
    { step: "elapse", ms: 20_000, why: "four check periods after B's new contact" },
    { step: "notices", home: "a", session: "a.caller", contains: "Reconciled with", as: "rounds" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "A holds no open task: no candidate, so B's new contact (both endpoints witnessed) marks no round and nothing is queried.",
}

const r1m1NoChange: Plan = {
  case: "K-FI-R1M1 no change",
  setup: { a: R1M1_A, b: R1M1_B },
  steps: [
    ...heldTask("R1M1"),
    { step: "endpoint", home: "b", as: "b.endpoint.before" },
    { step: "elapse", ms: 20_000, why: "four check periods with B unchanged" },
    { step: "endpoint", home: "b", as: "b.endpoint.after" },
    { step: "notices", home: "a", session: "a.caller", contains: "Reconciled with", as: "rounds" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes: "B is never restarted: one boot, one endpoint, witnessed at the start and the end of the four periods.",
}

/** END-RESTART-GRACE, the known side: A's own N recorded the end; A restarts inside the grace. */
const grace: Plan = {
  case: "K-FI-END-RESTART-GRACE",
  setup: { a: { state: "linked", boot: { settings: { peer: { ordinaryPeriodMs: 30_000 } } } }, b: linked },
  steps: [
    ...heldTask("grace"),
    { step: "stop", home: "b" },
    send("a", "a.caller", message("b", "b.h", "Fixture grace note"), "u"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a.before" },
    { step: "helper", home: "b", action: "retire", as: "retirement" },
    { step: "elapse", ms: 35_000, why: "U's 30 s period ends while A is down; A restarts inside the 15-minute grace" },
    { step: "clock", as: "a.restart.at" },
    { step: "start", home: "a" },
    { step: "session", home: "a", as: "a.view" },
    swept("a", "a.view"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "The missed side stays a unit-level 1a limit (`dispatch.test.ts`, CP-ocp-113 §15.1). A's notice for the closed task is the harness's to answer.",
}

/** NH11 (h) and (i), the co-owner's check 12: N's dispatch lost at K's last cuts before an irreversible step. */
const nh11h: Plan = {
  case: "K-FI-NH11 (h)",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.h" },
    { step: "stop", home: "a" },
    { step: "start", home: "a", boot: { cuts: [{ cut: "k.open.before-cut", action: "hold", fire: "once" }] } },
    { step: "reached", home: "a", cut: "k.open.before-cut" },
    { step: "call", home: "a", session: "a.caller", tool: "session_status", args: {}, as: "held.own" },
    { step: "n-off", home: "a", as: "a.off" },
    { step: "release", home: "a", cut: "k.open.before-cut" },
    own("a", "a.caller", { links: "links-off" }, "off.own"),
    send("a", "a.caller", task("b", "b.h", "Fixture NH11 refused"), "send"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes: "(h2), N's state no longer open with no event, needs an N-owned control and stays at D.",
}

const decisionHeld = (offBeforeRelease: boolean): readonly Step[] => [
  { step: "session", home: "a", as: "a.caller" },
  { step: "session", home: "b", as: "b.h" },
  ...(offBeforeRelease
    ? []
    : [{ step: "reply", home: "b", to: "Fixture NH11 task", with: { text: "Fixture NH11 task read" } } as Step]),
  { step: "arm", home: "b", cut: { cut: "k.decision.before-gate", action: "hold", fire: "once" } },
  ...inTurn("a", "a.caller", task("b", "b.h", "Fixture NH11 task"), "t", "Fixture begin t"),
  { step: "reached", home: "b", cut: "k.decision.before-gate" },
  ...(offBeforeRelease ? [{ step: "n-off", home: "b", as: "b.off" } as Step] : []),
  { step: "release", home: "b", cut: "k.decision.before-gate" },
  { step: "settle", home: "a", session: "a.caller" },
  ...(offBeforeRelease ? [] : [{ step: "n-off", home: "b", as: "b.off" } as Step]),
  { step: "stop", home: "b" },
  { step: "read", home: "b", as: "b" },
  { step: "stop", home: "a" },
  { step: "read", home: "a", as: "a" },
]
const nh11i: Plan = {
  case: "K-FI-NH11 (i)",
  setup: { a: linked, b: linked },
  steps: decisionHeld(true),
  notes:
    "B's decision is held at its gate (`receive.ts:606`) while its dispatch goes off; B's first decision gate after arming is this task's. If N's close cannot complete with the request held, CP-ocp-115 closes that listener's own accepted session (its F5 note).",
}
const nh11iKept: Plan = {
  case: "K-FI-NH11 (i) control",
  setup: { a: linked, b: linked },
  steps: decisionHeld(false),
  notes: "The same held decision released before the loss: committed before the event, it stands.",
}

/** H2b: a reserved start at B, and the registry's guard held while B boots after A's retirement. */
const stagedBoot: readonly Step[] = [
  { step: "start", home: "b", boot: { cuts: [{ cut: "k.branch.after-storage", action: "hold", fire: "once" }] } },
  { step: "reached", home: "b", cut: "k.branch.after-storage" },
  { step: "store-hold", as: "guard" },
  { step: "release", home: "b", cut: "k.branch.after-storage" },
  { step: "elapse", ms: 5_000, why: "B classifies; its finisher's authorization reads busy and the start waits" },
  { step: "probe", home: "b", item: "s", as: "s.held" },
  { step: "store-release", as: "guard" },
  { step: "session", home: "b", as: "b.view" },
  swept("b", "b.view"),
  { step: "stop", home: "b" },
  { step: "read", home: "b", as: "b" },
]
const H2B_NOTE =
  "The guard is taken after N's attach is active (at K's post-attach cut), never across it: held across the attach it would latch N's fact `unavailable (store-busy)`, the wrong case (CP-ocp-115's F5 note)."
const h2bOpen: Plan = {
  case: "K-FI-H2b open",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    ...pendingStart("a", "a.caller", "b", "Fixture H2b start", "s"),
    { step: "read", home: "b", as: "b.before" },
    { step: "stop", home: "a" },
    { step: "helper", home: "a", action: "retire", as: "retirement" },
    ...stagedBoot,
  ],
  notes: H2B_NOTE,
}
const h2bClosed: Plan = {
  case: "K-FI-H2b closed",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    ...pendingStart("a", "a.caller", "b", "Fixture H2b start", "s"),
    { step: "read", home: "b", as: "b.before" },
    { step: "seed", home: "b", seed: "close-reserved-start", item: "s" },
    { step: "stop", home: "a" },
    { step: "helper", home: "a", action: "retire", as: "retirement" },
    ...stagedBoot,
  ],
  notes: `${H2B_NOTE} The start's row is closed by a labelled seed (no real turn closes an uncreated reserved start: tranche-2 research §2.9).`,
}

/** H2c: a native exchange between two of B's own sessions, in each phase. */
const exchange = (phase: "free" | "held"): readonly Step[] => [
  { step: "session", home: "b", as: `b.${phase}.x` },
  { step: "session", home: "b", as: `b.${phase}.y` },
  {
    step: "reply",
    home: "b",
    to: `Fixture H2c ${phase} task`,
    with: {
      tool: "interlink",
      args: { kind: "return", task: item(`${phase}.task`), prompt: `Fixture H2c ${phase} back` },
      as: `${phase}.return`,
    },
  },
  { step: "reply", home: "b", to: `Fixture H2c ${phase} back`, with: { text: `Fixture H2c ${phase} back read` } },
  { step: "reply", home: "b", to: `Fixture H2c ${phase} note`, with: { text: `Fixture H2c ${phase} note read` } },
  { step: "clock", as: `${phase}.start` },
  send(
    "b",
    `b.${phase}.x`,
    { kind: "task", sessionID: at(`b.${phase}.y`), prompt: `Fixture H2c ${phase} task` },
    `${phase}.task`,
  ),
  { step: "settle", home: "b", session: `b.${phase}.y` },
  { step: "settle", home: "b", session: `b.${phase}.x` },
  send(
    "b",
    `b.${phase}.x`,
    { kind: "message", sessionID: at(`b.${phase}.y`), prompt: `Fixture H2c ${phase} note` },
    `${phase}.message`,
  ),
  { step: "settle", home: "b", session: `b.${phase}.y` },
  { step: "clock", as: `${phase}.end` },
]
/**
 * H2c's held window: longer than an agent send's brief wait for N's guard (`peerTxPatient`, 775 ms in all,
 * `peer/scope.ts` `AGENT_GUARD_WAITS_MS`), so a new send inside it is refused, and far shorter than the run, so the
 * point is deferral and recovery, not a starved home. The plan's own rest after the later send keeps it near 3 s.
 * There is no separate maximum: the release must come before the first retry's due time D (the refused attempt's
 * observation plus `retrySteps[0]`, just over 10 s after the window's clock), which the verdict checks exactly. A
 * fixed bound beside it could only be looser, or shadow that check a few milliseconds early. The plan's window is
 * about 3-4 s, leaving about 6 s before D; were that margin to grow tight, B's fixture preparation would move before
 * the hold, never the work under test.
 */
export const H2C_WINDOW_MIN_MS = 2_000
const H2C_WINDOW_REST_MS = 1_500
/**
 * H2c's peer side, in each phase, on homes whose links read on first (B's start leased): A's task to a session of B's,
 * which B returns, and a later message from A to the same session. The task's first attempt is held at its claim's
 * commit (`k.claim.after-commit`, after the outbox row and the claim commit, before any byte). In the held phase N's
 * guard is taken there and the attempt released: N's pre-send sample reads busy and answers `notSent`, so the item
 * stays owed for its retry, K's first retry step after that attempt (`retrySteps[0]`, 10 s). The later message is a
 * new send inside the window: its record waits out the guard briefly and is refused, nothing written; sent again after
 * the release, it goes once. In the free phase each goes at once.
 */
const peerSide = (phase: "free" | "held"): readonly Step[] => {
  const held = phase === "held"
  const late = message("b", `b.${phase}.h`, `Fixture H2c ${phase} late note`)
  return [
    { step: "session", home: "a", as: `a.${phase}.c` },
    { step: "session", home: "a", as: `a.${phase}.d` },
    { step: "session", home: "b", as: `b.${phase}.h` },
    {
      step: "reply",
      home: "b",
      to: `Fixture H2c ${phase} peer task`,
      with: {
        tool: "interlink",
        args: { kind: "return", task: item(`${phase}.peer`), prompt: `Fixture H2c ${phase} peer back` },
        as: `${phase}.peer.return`,
      },
    },
    {
      step: "reply",
      home: "a",
      to: `Fixture H2c ${phase} peer back`,
      with: { text: `Fixture H2c ${phase} peer read` },
    },
    {
      step: "reply",
      home: "b",
      to: `Fixture H2c ${phase} late note`,
      with: { text: `Fixture H2c ${phase} late read` },
    },
    own("a", `a.${phase}.c`, { links: "on" }, `${phase}.a.linked`),
    own("b", `b.${phase}.h`, { links: "on" }, `${phase}.b.linked`),
    { step: "clock", as: `${phase}.begin` },
    { step: "arm", home: "a", cut: { cut: "k.claim.after-commit", action: "hold", fire: "once" } },
    ...inTurn(
      "a",
      `a.${phase}.c`,
      task("b", `b.${phase}.h`, `Fixture H2c ${phase} peer task`),
      `${phase}.peer`,
      `Fixture begin H2c ${phase}`,
    ),
    { step: "reached", home: "a", cut: "k.claim.after-commit" },
    ...(held ? [{ step: "store-hold", as: "guard" } as Step] : []),
    { step: "clock", as: `${phase}.window` },
    { step: "release", home: "a", cut: "k.claim.after-commit" },
    ...exchange(phase),
    send("a", `a.${phase}.d`, late, `${phase}.late`),
    ...(held
      ? ([
          {
            step: "elapse",
            ms: H2C_WINDOW_REST_MS,
            why: "the window's rest: the task stays owed for its retry, nothing else is sent",
          },
          { step: "store-release", as: "guard" },
          send("a", `a.${phase}.d`, late, `${phase}.late.again`),
        ] as Step[])
      : []),
    record("a", `a.${phase}.c`, `${phase}.peer`, { task: "returned" }),
    { step: "settle", home: "b", session: `b.${phase}.h` },
    { step: "settle", home: "a", session: `a.${phase}.c` },
    own("a", `a.${phase}.c`, { links: "on" }, `${phase}.a.after`),
    own("b", `b.${phase}.h`, { links: "on" }, `${phase}.b.after`),
    { step: "clock", as: `${phase}.done` },
  ]
}
const h2c: Plan = {
  case: "K-FI-H2c",
  setup: { a: linked, b: linked },
  steps: [
    ...peerSide("free"),
    ...peerSide("held"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes:
    "The co-owner's C20 (c) condition and its bounded added row (2026-11-25), judged against the retry's actual due time and each effect's own record (the cross-family review's MUST 1 and 2, 2026-11-29). Both homes linked; the guard is taken only after both read links on and A's peer task's first claim has committed, held for a bounded window (about 3 s), then released. In each phase a native exchange on B (task, return, message between two local sessions) runs beside one peer task from A, which B returns, and a later message from A. Against the free phase: the same normalized native rows, no deferred or busy text, the native exchange within the free one's range. The peer task: delivered and returned exactly once, accepted on its second attempt, at its due time D, the first attempt's refusal R (from the harness's sample of A's row, taken inside the window before the release) plus one retry step: release < D <= claim <= acceptance <= D + 1.5 s; the window's clock plus the step is only D's floor, reported. A due time brought forward after R (a contact with B does that) is inconclusive and reported as that contact; a later one fails. Each input lands in its intended session by native's own record: the task and the later message in b.<p>.h, the return in a.<p>.c; the later message's receipt is bound to its row, and across the whole phase the K rows on both homes are exactly the task, its return and that message. The later message sent inside the window ends in the tool's refusal, exactly the store-busy text, with no A outbox row for that call; sent again after the release, it goes once. The harness supplies, beside the usual facts: `sessions` (each `session` step's ID by name), `tools` (each recorded call's terminal state and native session, message and call by name) and the sample as facts `held.sample.*` (`at`, the read's clock; `task`; `local_session`, `local_message`, `local_call`; `attempts`, `delivery`, `in_flight`, `first_sent_at`, `last_attempt_at`, `next_attempt_at`; `observation.type`, `observation.text`, `observation.at`). The boot is no longer held: since CP-ocp-114's N1, a boot that finds the guard held past 2 s starts with its links off (`store-busy`), a different case. Because the held task is accepted on a retried attempt, A's caller (a.held.c) is also given the passive \"was delivered to\" notice (`dispatch.ts:612-616`, the notice K-H-PASSIVE samples): it wakes nothing and is served as a passive input on that session's next model request, an adapter allowance the harness grants by name (`passivesServedOnA`), not scored here; the free phase's first-attempt acceptance gives none. Reports the window, the time from release to acceptance, the delay after D, D's distance from its floor and the attempt it was picked up on.",
}

/** H2d: no end hint produced, by construction; A's open-relationship check ends the scope from the store. */
export const H2D_CHECK_MS = 5_000
/**
 * The worker keeps the deadline its last open check armed, so after A's last open relationship closes it makes one
 * final scan, which finds nothing open and arms nothing (`worker.ts:288-293, 386-396`). That scan comes by the close
 * plus one check period; this margin covers the timer's lateness and the final pass's own work. It stays below a
 * period, so a worker that re-arms its check, scanning again by the close plus two periods, falls after the bound.
 */
export const H2D_FINAL_SCAN_MARGIN_MS = 2_000
/**
 * Wall and monotonic elapsed time over an H2d window, in one process, agree to well within this unless the wall clock
 * stepped: NTP slewing moves at most about 8 ms over 15 s, and each pair is read at one instant. It stays far below the
 * margin, so a judged run's scan times cannot have moved past the bound. The controller and the child are each held to
 * it over their own pairs.
 */
export const H2D_CLOCK_STEP_TOLERANCE_MS = 200
const CHECK_5S = { settings: { peer: { openCheckMs: H2D_CHECK_MS } } } as const
const quiet = (as: string, home: Home = "a", session = "a.caller"): readonly Step[] => [
  { step: "settle", home, session },
  { step: "mark", home, as },
  {
    step: "elapse",
    ms: 3 * H2D_CHECK_MS,
    why: "three check periods: a worker that re-arms its check scans again by the close plus two periods, after the final-scan bound (close + one period + 2 s) and inside the window",
  },
  // The window's end on both clocks: a wall step inside the window makes its scan times unreadable (the worker
  // compares wall deadlines but sleeps relative times), so the verdict is inconclusive rather than pass or fail.
  { step: "clock", as: `${as}.end` },
  { step: "count", home, cut: "k.worker.after-scan", since: as, as: `${as}.wakes` },
  { step: "count", home, cut: "n.store.validity-return", since: as, as: `${as}.reads` },
  // The home's own links line at the window's end: N's fatal listener path (`dispatch-off`) has no cut, so links that
  // went off during the window show only here.
  { step: "call", home, session, tool: "session_status", args: {}, as: `${as}.own` },
]
const h2dEnd: readonly Step[] = [
  { step: "stop", home: "b" },
  { step: "helper", home: "b", action: "retire", as: "retirement" },
  status("a", "a.caller", { task: "closed" }, undefined, { mode: "task", task: item("t") }, MINUTE),
  ...quiet("after"),
  { step: "stop", home: "a" },
  { step: "read", home: "a", as: "a" },
  { step: "start", home: "b" },
  { step: "session", home: "b", as: "b.view" },
  swept("b", "b.view"),
  { step: "stop", home: "b" },
  { step: "read", home: "b", as: "b" },
]
const H2D_NOTE =
  "No hint produced, by construction: N produces `membership-changed` only from a transport sample of B (an inbound request or A's own dial); B is stopped, and A holds no owed item for B and makes no call toward B after B stops. K cannot tell a withheld hint from one never produced. A's and B's notices are the harness's to answer."
const h2dOff: Plan = {
  case: "K-FI-H2d off",
  setup: { a: linked, b: linked },
  steps: [
    ...heldTask("H2d"),
    { step: "stop", home: "a" },
    { step: "start", home: "a", boot: { listenerOff: true, ...CHECK_5S } },
    own("a", "a.caller", { links: "links-off" }, "off.own"),
    ...h2dEnd,
  ],
  notes: `${H2D_NOTE} A's links are off: no listener, and the dial refuses before its sample.`,
}
const h2dLinked: Plan = {
  case: "K-FI-H2d linked",
  setup: { a: { state: "linked", boot: CHECK_5S }, b: linked },
  steps: [
    ...heldTask("H2d"),
    { step: "call", home: "a", session: "a.caller", tool: "session_status", args: {}, as: "linked.own" },
    ...h2dEnd,
  ],
  notes: `${H2D_NOTE} A stays linked; the stop-when-empty mutant is caught here by a second scan after the final-scan bound.`,
}
const h2dKept: Plan = {
  case: "K-FI-H2d control",
  setup: { a: { state: "linked", boot: CHECK_5S }, b: linked },
  steps: [
    ...heldTask("H2d"),
    { step: "stop", home: "b" },
    { step: "start", home: "b" },
    { step: "elapse", ms: 20_000, why: "four check periods; nothing ended" },
    { step: "reply", home: "a", to: "Fixture H2d back", with: { text: "Fixture H2d back read" } },
    send("b", "b.h", { kind: "return", task: item("t"), prompt: "Fixture H2d back" }, "back"),
    record("a", "a.caller", "t", { task: "returned" }),
    ...quiet("idle"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
    { step: "stop", home: "b" },
  ],
  notes:
    "The confusable side (B only restarted; the store says valid with the stored pair) and the idle-valid control: once T returns, no open relationship, so at most the worker's one final scan by the bound, nothing after it, and no validity read at A.",
}
const h2dHeld: Plan = {
  case: "K-FI-H2d held",
  setup: { a: { state: "linked", boot: CHECK_5S }, b: linked },
  steps: [
    ...heldTask("H2d"),
    // N4a's order: B published normally and is stopped before the signed write; A stays live and reads held.
    { step: "stop", home: "b" },
    { step: "conflict", home: "b", action: "equivocate", as: "held" },
    { step: "session", home: "a", as: "a.view" },
    peers("a", "a.view", { scopes: "held" }, "a.held", MINUTE),
    { step: "helper", home: "b", action: "retire", as: "retirement" },
    status("a", "a.caller", { task: "closed" }, undefined, { mode: "task", task: item("t") }, MINUTE),
    ...quiet("after"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes: `Needs N4a, in its order: B stopped for the signed write, A live. A's scope with B is durably held, with T open in it, when the stopped B retires; B is not restarted (its own side is the off and linked variants'). ${H2D_NOTE}`,
}

/**
 * K-H-WAITING (the co-owner's held message-only finding, live): a message waiting at B opens no relationship, yet keeps
 * B's open-relationship check armed (`peer/worker.ts`'s `openScopes`, `InterlinkPeerInputs.waiting`), so B, live, reads
 * A's end, or a hold that resolves, within one check period, and then disarms. B's check period is H2d's, so the
 * final-scan rule is H2d's (`H2D_CHECK_MS`, `H2D_FINAL_SCAN_MARGIN_MS`).
 */
const WAITING_B = {
  state: "linked",
  boot: { settings: { peer: { sampleAgeMs: -1, openCheckMs: H2D_CHECK_MS } } },
} as const
const WAITING_DEFAULTS = { settings: { peer: { openCheckMs: H2D_CHECK_MS } } } as const
const WAITING_TEXT = "Fixture K-H-WAITING message"
const waitingMessage: readonly Step[] = [
  { step: "session", home: "a", as: "a.caller" },
  { step: "session", home: "b", as: "b.r" },
  send("a", "a.caller", message("b", "b.r", WAITING_TEXT), "m"),
]
/** Two check periods while the message waits: under the fix B's check rereads its scope with A in each. */
const twoPeriods = (why: string): Step => ({
  step: "elapse",
  ms: 2 * H2D_CHECK_MS + H2D_FINAL_SCAN_MARGIN_MS,
  why,
})
const WAITING_NOTE =
  "No end hint is produced, by construction: A is stopped, and B holds no owed item for A and makes no call toward it, so only B's check reads the end."
const waitingEnded: Plan = {
  case: "K-H-WAITING",
  setup: { a: linked, b: WAITING_B },
  steps: [
    ...waitingMessage,
    { step: "mark", home: "b", as: "armed" },
    twoPeriods("B's check rereads A's scope each period while only the message waits"),
    { step: "count", home: "b", cut: "n.store.validity-return", since: "armed", as: "armed.reads" },
    { step: "stop", home: "a" },
    { step: "clock", as: "retiring" },
    { step: "helper", home: "a", action: "retire", as: "retirement" },
    { step: "clock", as: "retired" },
    { step: "session", home: "b", as: "b.view" },
    peers("b", "b.view", { scopes: "ended" }, "b.ended", MINUTE),
    ...quiet("after", "b", "b.view"),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes: `At B every sample is stale (\`sampleAgeMs: -1\`), so the accepted message waits, pending, and B stays live throughout. No reply is armed at B for the message, so a turn there fails the run. ${WAITING_NOTE} After A's retirement B's next check reads the end, withdraws the message ("relationship ended"), ends and sweeps the scope; with nothing left waiting, its next check finds nothing and arms nothing.`,
}
const waitingKept: Plan = {
  case: "K-H-WAITING control",
  setup: { a: linked, b: { state: "linked", boot: WAITING_DEFAULTS } },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.r" },
    { step: "reply", home: "b", to: WAITING_TEXT, with: { text: `${WAITING_TEXT} read` } },
    send("a", "a.caller", message("b", "b.r", WAITING_TEXT), "m"),
    { step: "settle", home: "b", session: "b.r" },
    { step: "stop", home: "a" },
    { step: "helper", home: "a", action: "retire", as: "retirement" },
    { step: "clock", as: "retired" },
    ...quiet("idle", "b", "b.r"),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes:
    "The same scope with the message admitted at once (default sample age): nothing open and nothing waiting at B, so B arms no check and reads nothing after A's retirement; its scope stays valid. The message's turn is answered by the armed reply.",
}
const waitingRestored: Plan = {
  case: "K-H-WAITING restored",
  setup: { a: linked, b: WAITING_B },
  steps: [
    ...waitingMessage,
    // N4a's order: A, the publisher, published normally and is stopped before the signed write; B stays live and
    // reads held. A is not restarted.
    { step: "stop", home: "a" },
    { step: "conflict", home: "a", action: "equivocate", as: "held" },
    { step: "session", home: "b", as: "b.view" },
    peers("b", "b.view", { scopes: "held" }, "b.held", MINUTE),
    // B restarts with the default sample age, so a fresh sample can admit; the hold, and the message, stay.
    { step: "stop", home: "b" },
    { step: "start", home: "b", boot: WAITING_DEFAULTS },
    { step: "reply", home: "b", to: WAITING_TEXT, with: { text: `${WAITING_TEXT} read` } },
    peers("b", "b.view", { scopes: "held" }, "b.held.again", MINUTE),
    { step: "mark", home: "b", as: "resolved" },
    { step: "conflict", home: "a", action: "resolve", as: "valid" },
    twoPeriods("B's check reads the clean record within one period; the restore admits the message in its own scan"),
    { step: "clock", as: "resolved.end" },
    { step: "count", home: "b", cut: "il.admit.after-enqueue", since: "resolved", as: "admits" },
    { step: "settle", home: "b", session: "b.r" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes: `Needs N4a with A as the publisher: A stopped for both signed writes, B live reading held, then valid on the same admission. B first holds the message waiting (\`sampleAgeMs: -1\`); its check, armed by the waiting message alone, reads the hold. Restarted with the default sample age, B's check keeps reading held; after the clean record its check reads valid with the stored pair, the restore keeps its re-trigger's key, and the next scan, at once, re-drives and admits the message (\`3a2d62d943\`). Before the fix it was admitted only at the next check, a period later. ${WAITING_NOTE}`,
}

/** R1H2, NH4 (p) and K-CTL-6: the pre-K build on a K-migrated home. */
const crashed: readonly Step[] = [
  { step: "session", home: "a", as: "a.caller" },
  ...pendingStart("a", "a.caller", "b", "Fixture R1H2 start", "s"),
  { step: "read", home: "b", as: "b.before" },
  { step: "helper", home: "b", action: "retire", as: "retirement" },
]
const r1h2: Plan = {
  case: "K-FI-R1H2",
  setup: { a: linked, b: linked },
  steps: [
    ...crashed,
    // K §16 step 3's predicate read while the retired boot's sweep is held after its fence: not done.
    { step: "start", home: "b", boot: { cuts: [{ cut: "k.end.after-fence", action: "hold", fire: "once" }] } },
    { step: "reached", home: "b", cut: "k.end.after-fence" },
    { step: "session", home: "b", as: "b.view" },
    { step: "call", home: "b", session: "b.view", tool: "session_status", args: { mode: "peers" }, as: "b.proof.held" },
    { step: "release", home: "b", cut: "k.end.after-fence" },
    // The same predicate after the sweep, read as the last act before the stop (K §16 step 3): done.
    peers("b", "b.view", { completion: "done" }, "b.done"),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b.k" },
    { step: "start", home: "b", boot: { build: "pre-K" } },
    {
      step: "elapse",
      ms: 10_000,
      why: "the pre-K build's first boot; no reply is armed for the start, so a turn fails the run",
    },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b.prek" },
  ],
}
const r1h2Hazard: Plan = {
  case: "K-FI-R1H2 hazard",
  setup: { a: linked, b: linked },
  steps: [
    ...crashed,
    { step: "reply", home: "b", to: "Fixture R1H2 start", with: { text: "Fixture R1H2 start read" } },
    { step: "start", home: "b", boot: { build: "pre-K" } },
    { step: "elapse", ms: 10_000, why: "the pre-K build's first boot on the unswept crash state" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b.prek" },
  ],
  notes:
    "Passes when the bad effect is observed: the pre-K build creates the start's session. It proves the crash state is real, and K-FI-R1H2's verdict must fail on it.",
}
const r1h2Done: Plan = {
  case: "K-FI-R1H2 done",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "reply", home: "b", to: "Fixture R1H2 done start", with: { text: "Fixture R1H2 done start read" } },
    send("a", "a.caller", start("b", "Fixture R1H2 done start"), "s"),
    record("a", "a.caller", "s", { delivery: "accepted" }),
    { step: "stop", home: "a" },
    { step: "stop", home: "b" },
    { step: "helper", home: "b", action: "retire", as: "retirement" },
    { step: "start", home: "b" },
    { step: "session", home: "b", as: "b.view" },
    peers("b", "b.view", { completion: "done" }, "b.done"),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes: "No crash: B's completion reads done at once, with A stopped; no acknowledgment from A is awaited.",
}

// B's sample of the scope ages out within seconds, so the revert's undo site finds none fresh and waits.
const NH4P_SAMPLE_MS = 3_000
const nh4p: Plan = {
  case: "K-FI-NH4 (p)",
  setup: { a: linked, b: { state: "linked", boot: { settings: { peer: { sampleAgeMs: NH4P_SAMPLE_MS } } } } },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.r" },
    { step: "reply", home: "b", to: "Fixture NH4 first", with: { text: "Fixture NH4 first done" } },
    { step: "prompt", home: "b", session: "b.r", text: "Fixture NH4 first" },
    { step: "settle", home: "b", session: "b.r" },
    // Staged on the idle session: native wakes no turn while it stays staged, so the message is admitted unread.
    { step: "revert", home: "b", session: "b.r", action: "stage", at: "Fixture NH4 first" },
    send("a", "a.caller", message("b", "b.r", "Fixture NH4 message"), "m"),
    {
      step: "elapse",
      ms: NH4P_SAMPLE_MS + 2_000,
      why: "B's last sample of the scope ages past sampleAgeMs: no peer activity, no open relationship at B",
    },
    // The commit deletes the message's inbox entry; the undo site's guard waits, so it stays admitted and absent.
    { step: "revert", home: "b", session: "b.r", action: "commit" },
    { step: "settle", home: "b", session: "b.r" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b.before" },
    { step: "helper", home: "b", action: "retire", as: "retirement" },
    { step: "start", home: "b" },
    { step: "session", home: "b", as: "b.view" },
    peers("b", "b.view", { completion: "done" }, "b.done"),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b.k" },
    { step: "start", home: "b", boot: { build: "pre-K" } },
    {
      step: "elapse",
      ms: 10_000,
      why: "the pre-K build's first boot; no reply is armed for the message, so a turn fails the run",
    },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b.prek" },
  ],
  notes:
    "Native refuses a revert while a turn runs, so the user stages it on the idle session first: no turn runs while it is staged, and the message is admitted unread (`il/rows.ts:254-261`). The commit deletes its inbox entry; the revert subscriber's undo site asks K's guard (`il/lifecycle.ts:201-215`), which waits without a fresh sample, so the message stays admitted and absent until the end withdraws it. With a fresh sample the guard admits and native re-admits it: no absence, and `b.before` fails. The retirement follows. (x) stays at unit level, a named 1a limit (no cut before the revert subscriber's repair).",
}

const ctl6: Plan = {
  case: "K-CTL-6",
  setup: { a: linked, b: linked },
  steps: [
    ...heldTask("CTL6"),
    { step: "stop", home: "b" },
    // The labelled unsafe bypass: B downgraded with T open, past the downgrade check.
    { step: "start", home: "b", boot: { build: "pre-K" } },
    { step: "reply", home: "b", to: "Fixture CTL6 busy", with: { text: "Fixture CTL6 busy done" }, hold: true },
    { step: "prompt", home: "b", session: "b.h", text: "Fixture CTL6 busy" },
    { step: "stop-session", home: "b", session: "b.h" },
    { step: "unhold", home: "b", to: "Fixture CTL6 busy" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b.prek" },
    { step: "start", home: "b" },
    record("a", "a.caller", "t", { task: "stopped" }),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    'A labelled unsafe bypass (CP-ocp-115 §5): on the pre-K build the user\'s Stop closes T natively with no peer notice; the re-upgraded K\'s backstop writes the one missing report. At A two orders are designed and both pass, named in the verdict\'s checks: the report first (it wakes A\'s caller: "Task <t> was stopped on <B>"), or, when B\'s fresh hello raises address-changed at A first, a reconcile round ("Reconciled with <B> ..." / "Task <t> was stopped there ..." wakes the caller) and then the report, passive and labelled "(about an earlier state of this task)". A\'s copy of the report carries the report\'s own ID.',
}

/** NH10's remaining checks: an uncertain and a reserved item inherited by a copy, then its fresh enrolment. */
const nh10Exposed: Plan = {
  case: "K-FI-NH10 exposed",
  setup: {
    a: { state: "linked", boot: { settings: { peer: { ordinaryPeriodMs: MINUTE } } } },
    b: { state: "linked", boot: { settings: { peer: { coldLoadWaitMs: 0 } } } },
  },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    { step: "session", home: "b", as: "b.h" },
    { step: "reply", home: "b", to: "Fixture NH10 start", with: { text: "Fixture NH10 start read" } },
    send("a", "a.caller", start("b", "Fixture NH10 start"), "r"),
    // No reply for u at B: A dies after u's claim commits and before any byte, and stays down; the copy never sends.
    { step: "arm", home: "a", cut: { cut: "k.claim.after-commit", action: "kill", fire: "once" } },
    ...inTurn("a", "a.caller", task("b", "b.h", "Fixture NH10 task"), "u", "Fixture begin u"),
    { step: "killed", home: "a", cut: "k.claim.after-commit" },
    { step: "copy", from: "a", to: "copy" },
    { step: "start", home: "copy" },
    { step: "session", home: "copy", as: "copy.view" },
    own("copy", "copy.view", { links: "links-off" }, "copy.off.own"),
    peers("copy", "copy.view", { items: 0 }, undefined, 4 * MINUTE),
    { step: "notices", home: "copy", session: "a.caller", contains: "delivery unknown", as: "unknown" },
    {
      step: "notices",
      home: "copy",
      session: "a.caller",
      contains: "reserved it and had not finished",
      as: "reserved",
    },
    { step: "notices", home: "copy", session: "a.caller", contains: "was not delivered", as: "not" },
    { step: "stop", home: "copy" },
    { step: "read", home: "copy", as: "copy.off" },
    { step: "helper", home: "copy", action: "enroll", as: "enrolment" },
    { step: "start", home: "copy" },
    peers("copy", "copy.view", { scopes: "ended", cause: "copy" }),
    { step: "notices", home: "copy", session: "a.caller", contains: "This home is a copy of another", as: "copied" },
    { step: "stop", home: "copy" },
    { step: "read", home: "copy", as: "copy" },
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes: `B answers the start \`reserved\` at once (\`coldLoadWaitMs: 0\`); A dies after the task's claim commits, so the copy's prepass finds it in flight and it becomes uncertain. A stays down, and B, stopped and read at the end, holds no row or receipt for the task. The copy's notices are the harness's to answer. ${COPY_VAULT}`,
}

/** Co-owner check 1 (CP-ocp-115 H-CUTOVER): N's old-profile reader must let K end the scope positively. */
const check1 = (reader: "reads" | "busy", name: CaseName): Plan => ({
  case: name,
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.caller" },
    ...pendingStart("a", "a.caller", "b", "Fixture check start", "s"),
    { step: "stop", home: "a" },
    { step: "n-fixture", name: "later-profile-end", of: "a" },
    ...(reader === "reads"
      ? [
          { step: "start", home: "b" } as Step,
          { step: "session", home: "b", as: "b.view" } as Step,
          own("b", "b.view", { links: "on" }, "b.on"),
          swept("b", "b.view"),
        ]
      : [
          // N's bootstrap meets the held guard, retries its bounded 2 s and fixes the fact `unavailable`
          // (store-busy) for the boot: the reader never runs, and K makes no N call.
          { step: "store-hold", as: "guard" } as Step,
          { step: "start", home: "b" } as Step,
          { step: "session", home: "b", as: "b.view" } as Step,
          own("b", "b.view", { links: "links-off" }, "b.off"),
          { step: "store-release", as: "guard" } as Step,
          { step: "elapse", ms: 10_000, why: "nothing may end the scope without the reader" } as Step,
        ]),
    { step: "stop", home: "b" },
    { step: "read", home: "b", as: "b" },
  ],
  notes:
    "Both on the product build, whose terminal reader is N-02's own (`network/store.ts` `ended`): no commit has K and N's store without it, so the control keeps the reader from running instead, with the guard held across B's attach (N's fact `unavailable`, store-busy; K then makes no N call, K 2.8.2a). The positive keeps B's own fact active (links on), so the end cannot come from the retired-own-fact shortcut: B's reread of A's scope reads the `profile-end` and ends it (K 2.8.2, the worker's reread).",
})

/** Co-owner check 2 (with H-LEASE): K's storage waits for N's home lease, then links. */
const check2: Plan = {
  case: "K-H-CHECK-2",
  setup: { a: { state: "enrolled-stopped" }, b: linked },
  steps: [
    { step: "start", home: "a", boot: { cuts: [{ cut: "n.lease.acquired", action: "hold", fire: "once" }] } },
    { step: "reached", home: "a", cut: "n.lease.acquired" },
    { step: "elapse", ms: 3_000, why: "K's branch would have stored by now if it did not wait for the lease" },
    { step: "count", home: "a", cut: "k.branch.after-storage", as: "held.storage" },
    { step: "release", home: "a", cut: "n.lease.acquired" },
    { step: "session", home: "a", as: "a.caller" },
    own("a", "a.caller", { links: "on" }, "linked.own"),
    { step: "count", home: "a", cut: "k.branch.after-storage", as: "after.storage" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
}

/** K's plans, by K's case name. */
export const plans: Readonly<Record<CaseName, Plan>> = {
  "K-H-SMOKE": smoke,
  "K-T-COLLECTOR": collector,
  "K-FI-NH1 (d) held": held,
  "K-FI-NH1 (d) recovered": recovered,
  "K-FI-NH1 (d) failed": failed,
  "K-FI-NH12 (c)": ended,
  "K-FI-NH12 (c) control": kept,
  "K-FI-NH12 (f)": deferred,
  "K-FI-NH7 / BARRIER / H2a: commit": commit,
  "K-FI-NH7 / BARRIER / H2a: interrupt": interrupt,
  "K-FI-S83": leave,
  "K-FI-END-COPY-OWNER": owner,
  "K-FI-NH10": copied,
  "K-H-RETRY": retry,
  "K-H-RETRY control": retryInline,
  "K-H-PASSIVE": passiveHeld,
  "K-H-PASSIVE control": passiveFirst,
  "K-FI-S72": s72,
  "K-FI-S72 fenced": s72Fenced,
  "K-FI-S72 control": s72Kept,
  "K-FI-S74": s74,
  "K-FI-S75": s75,
  "K-FI-RK2c": rk2cOnce,
  "K-FI-RK2c every": rk2cEvery,
  "K-FI-RK2c resume step": rk2cResume,
  "K-FI-RK2c shutdown": rk2cShutdown,
  "K-FI-R1M1 restart": r1m1,
  "K-FI-R1M1 no candidate": r1m1NoCandidate,
  "K-FI-R1M1 no change": r1m1NoChange,
  "K-FI-END-RESTART-GRACE": grace,
  "K-FI-NH11 (h)": nh11h,
  "K-FI-NH11 (i)": nh11i,
  "K-FI-NH11 (i) control": nh11iKept,
  "K-FI-H2b open": h2bOpen,
  "K-FI-H2b closed": h2bClosed,
  "K-FI-H2c": h2c,
  "K-FI-H2d off": h2dOff,
  "K-FI-H2d linked": h2dLinked,
  "K-FI-H2d control": h2dKept,
  "K-FI-H2d held": h2dHeld,
  "K-H-WAITING": waitingEnded,
  "K-H-WAITING control": waitingKept,
  "K-H-WAITING restored": waitingRestored,
  "K-FI-R1H2": r1h2,
  "K-FI-R1H2 hazard": r1h2Hazard,
  "K-FI-R1H2 done": r1h2Done,
  "K-FI-NH4 (p)": nh4p,
  "K-CTL-6": ctl6,
  "K-FI-NH10 exposed": nh10Exposed,
  "K-H-CHECK-1": check1("reads", "K-H-CHECK-1"),
  "K-H-CHECK-1 control": check1("busy", "K-H-CHECK-1 control"),
  "K-H-CHECK-2": check2,
}
