// ACF: CP-ocp-113 slice 8 (CP-ocp-115's H cases). K's case plans: for each of K's H cases, its homes and the steps
// in order (which home, which session, which tool and arguments, what to wait for), and the names under which the
// harness records what K's verdict reads (`verdicts.ts`). CP-ocp-115 runs the steps: the processes, roots, turns and
// the child's hold, fail, interrupt and kill actions are its own (CP-ocp-115 §3). Tranche 1. Synthetic texts only.
import type { KCut, KTestControls } from "@opencode/core/acf/interlink/contract"
import type { CaseName, Until } from "./verdicts"

export type Home = "a" | "b" | "copy"

/**
 * A value resolved when its step runs: a fact the harness recorded (`<home>.service`, `<home>.project`), a session a
 * `session` step made, or the item ID of a recorded call (`metadata[name].id`). A reply's values resolve when the
 * reply is made.
 */
export type Ref = { readonly fact: string } | { readonly session: string } | { readonly item: string }
export type Arg = string | number | boolean | Ref
export type Args = Readonly<Record<string, Arg | readonly Arg[]>>

/** One of K's cuts, at a boot or armed on a running home: hold until released, fail, interrupt, or kill the process. */
export interface Cut {
  readonly cut: KCut
  readonly action: "hold" | "fail" | "interrupt" | "kill"
  readonly fire: "once" | "every"
}
/** How a home starts: the carrier's kernel part (cuts, K's shortened settings) and N's listener fault. */
export interface Boot {
  readonly cuts?: readonly Cut[]
  readonly settings?: KTestControls["settings"]
  readonly listenerOff?: true
}

/** What a session's scripted model does when the named input arrives (its text contains `to`). */
export type Reply = { readonly text: string } | { readonly tool: "interlink"; readonly args: Args; readonly as: string }

export type Step =
  /** Start a stopped home. */
  | { readonly step: "start"; readonly home: Home; readonly boot?: Boot }
  /** Stop a running home, gracefully. */
  | { readonly step: "stop"; readonly home: Home }
  /**
   * CP-ocp-114's helper on a stopped home. Records `<as>.result` (the reply's type) and, for `enroll`, the home's
   * new `<home>.service`. `background` starts it and goes on (`helper-done` waits); `when` runs it only if a fact
   * holds that value.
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
  | { readonly step: "reached"; readonly home: Home; readonly cut: KCut }
  | { readonly step: "release"; readonly home: Home; readonly cut: KCut }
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

/** NH12 (f) with (d): work done at A while its links are off, sent once at its next linked boot. */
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
    { step: "reply", home: "b", to: "was stopped by the user", with: { text: "Fixture stop read" } },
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
  notes: "B retries every 2 s, so its task sent while A was off is taken soon after A links.",
}

/** NH7, BARRIER and H2a: B's task decided at A while the helper retires B (never a live retirement of A itself). */
const commit: Plan = {
  case: "K-FI-NH7 / BARRIER / H2a: commit",
  setup: { a: linked, b: linked },
  steps: [
    { step: "session", home: "a", as: "a.holder" },
    { step: "session", home: "b", as: "b.caller" },
    { step: "reply", home: "a", to: "Fixture barrier", with: { text: "Fixture barrier read" } },
    { step: "reply", home: "a", to: "was cancelled", with: { text: "Fixture cancel read" } },
    { step: "arm", home: "a", cut: { cut: "k.tx.before-commit", action: "hold", fire: "once" } },
    send("b", "b.caller", task("a", "a.holder", "Fixture barrier"), "t"),
    { step: "reached", home: "a", cut: "k.tx.before-commit" },
    { step: "stop", home: "b" },
    { step: "helper", home: "b", action: "retire", as: "helper", background: true },
    { step: "elapse", ms: 3_000, why: "the helper takes the store's lock at once if nothing holds it" },
    { step: "fact", name: "helper.before-release", what: "whether the background helper had returned by now" },
    { step: "release", home: "a", cut: "k.tx.before-commit" },
    { step: "helper-done", home: "b", as: "helper" },
    { step: "helper", home: "b", action: "retire", as: "helper.retried", when: { fact: "helper.result", is: "busy" } },
    peers("a", "a.holder", { scopes: "ended" }, "a.peers"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "A is idle when the cut is armed, so its first transaction is B's task's decision. N's helper may wait for the lock or answer busy; both are covered.",
}

const interrupt: Plan = {
  case: "K-FI-NH7 / BARRIER / H2a: interrupt",
  setup: { a: linked, b: { state: "linked", boot: { settings: { peer: { retryEveryMs: 600_000 } } } } },
  steps: [
    { step: "session", home: "a", as: "a.holder" },
    { step: "session", home: "b", as: "b.caller" },
    // A message first, so A holds the relationship's scope before the interrupted decision.
    { step: "reply", home: "a", to: "Fixture warm", with: { text: "Fixture warm read" } },
    send(
      "b",
      "b.caller",
      { kind: "message", service: service("a"), sessionID: at("a.holder"), prompt: "Fixture warm" },
      "warm",
    ),
    { step: "settle", home: "a", session: "a.holder" },
    { step: "arm", home: "a", cut: { cut: "k.tx.before-commit", action: "interrupt", fire: "once" } },
    send("b", "b.caller", task("a", "a.holder", "Fixture interrupted"), "t"),
    { step: "reached", home: "a", cut: "k.tx.before-commit" },
    { step: "stop", home: "b" },
    { step: "helper", home: "b", action: "retire", as: "helper" },
    peers("a", "a.holder", { scopes: "ended" }, "a.peers"),
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes: "B retries only after ten minutes, and is stopped first, so the interrupted task is never decided again.",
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
    { step: "reply", home: "copy", to: "was cancelled", with: { text: "Fixture cancel read" } },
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
    // B down, so A's next item stays owed; its one-minute period is fixed when A writes it.
    { step: "stop", home: "b" },
    send("a", "a.caller", task("b", "b.holder", "Fixture owed"), "owed"),
    { step: "stop", home: "a" },
    { step: "copy", from: "a", to: "copy" },
    { step: "start", home: "a" },
    { step: "reply", home: "copy", to: "was not delivered", with: { text: "Fixture expiry read" } },
    { step: "start", home: "copy" },
    status("copy", "a.holder", { links: "links-off" }, "copy.off.own"),
    peers("copy", "a.caller", { items: 0 }, undefined, 4 * MINUTE),
    { step: "stop", home: "copy" },
    { step: "read", home: "copy", as: "copy.off" },
    { step: "helper", home: "copy", action: "enroll", as: "enrolment" },
    { step: "reply", home: "copy", to: "was cancelled", with: { text: "Fixture cancel read" } },
    { step: "start", home: "copy" },
    peers("copy", "a.holder", { scopes: "ended", cause: "copy" }),
    { step: "stop", home: "copy" },
    { step: "read", home: "copy", as: "copy" },
    { step: "stop", home: "a" },
    { step: "read", home: "a", as: "a" },
  ],
  notes:
    "The owed item expires before the copy's enrolment, so its one-notice-per-session check and the uncertain/reserved 'may have reached' negative are tranche 2's.",
}

/** Tranche 1's plans, by K's case name. */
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
}
