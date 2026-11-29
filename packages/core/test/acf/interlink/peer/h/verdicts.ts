// ACF: CP-ocp-113 slice 8 (CP-ocp-115's H cases). K's verdicts: what each of K's H cases must observe, judged from
// what the harness records (`Observation`), and the predicates the harness polls while a home runs (`meets`). K owns
// these semantics; CP-ocp-115 owns the processes, roots, turns and reports (CP-ocp-115 §3, rows 175 and 200). Every
// text shape below is built from K's own producers (`InterlinkText`), so a wording change moves the verdict with it.
// Tranche 1: K-H-SMOKE's K part, K-T-COLLECTOR, K-FI-NH1 (d), NH12 (c) and (f), NH7 with BARRIER and H2a, S83,
// END-COPY-OWNER and NH10. Tranche 2: K-H-RETRY, K-H-PASSIVE, S72, S74, S75, RK2c, R1M1's restart side,
// END-RESTART-GRACE's known side, NH11 (h) and (i), H2b-d, R1H2, NH4 (p), K-CTL-6, NH10's exposed items and the
// co-owner's checks 1 and 2. Later in slice 8: K-H-WAITING, with its control and restored side. Synthetic IDs only.
import { peerDefaults } from "@opencode/core/acf/interlink/contract"
import { InterlinkNetworkText } from "@opencode/core/acf/interlink/network/text"
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { H2C_WINDOW_MIN_MS, H2D_CHECK_MS, H2D_CLOCK_STEP_TOLERANCE_MS, H2D_FINAL_SCAN_MARGIN_MS } from "./plans"
import type { KRows, Outbox, PeerRow, Receipt, Scope } from "./read"

const words = InterlinkText.peer.status

/** What one H run recorded, by the names its plan gives (`plans.ts`). */
export interface Observation {
  /** `session_status` outputs, and `interlink` outputs (a success's text or a refusal's), by name. */
  readonly status: Readonly<Record<string, string>>
  /** K's rows from a home's database (`read.ts`), by name. */
  readonly rows: Readonly<Record<string, KRows>>
  /** `interlink` tool-success metadata, by name. */
  readonly metadata: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  /** Facts the harness records: each home's ServiceID as `<home>.service`, a helper's result, and the plan's own. */
  readonly facts: Readonly<Record<string, string | number | boolean | null>>
  /** IDs of rows a labelled seed wrote (`seeds.ts`); a verdict names those it read. Tranche 1 writes none. */
  readonly seeded: readonly string[]
  /** The sessions the plan's `session` steps created, by name: each one's session ID (read by K-FI-H2c). */
  readonly sessions?: Readonly<Record<string, string>>
  /**
   * Each recorded tool call, by the name it is recorded under (a `call` step's or a reply's tool `as`): its terminal
   * state and the native call it was, as the harness saw it end (read by K-FI-H2c).
   */
  readonly tools?: Readonly<Record<string, ToolCall>>
}

export interface ToolCall {
  readonly state: "completed" | "error"
  readonly session: string
  readonly message: string
  readonly call: string
}

export interface Verdict {
  readonly case: string
  readonly pass: boolean
  /** The conditions checked, in order; on a failure the last is the one not met. */
  readonly checks: readonly string[]
  readonly reason?: string
  /**
   * Set when the run cannot judge the case, with the reason: report it inconclusive and rerun, neither a pass nor a
   * failure. `pass` is then false and no condition was found unmet.
   */
  readonly inconclusive?: string
  /** The seeded rows this verdict read (CP-ocp-115 reports each case's). */
  readonly seeded: readonly string[]
}

// --- K's lines, as shapes built from their producers -------------------------------------------------------------

const AT = Date.UTC(2001, 1, 3, 4, 5)
const HOLE = "\u0001"
const TIME = "\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} [+-]\\d{2}:\\d{2}"
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** A producer's text as a pattern: its instant any local time, each hole one captured run of text. */
const shape = (text: string) =>
  new RegExp(
    `^${escape(text)
      .split(escape(InterlinkText.localTime(AT)))
      .join(TIME)
      .split(escape(HOLE))
      .join("(.*?)")}$`,
  )
const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim())

export type Links =
  | { readonly type: "on" }
  | { readonly type: "not-joined" }
  | { readonly type: "starting" }
  | { readonly type: "failed"; readonly cause: string }
  | { readonly type: "links-off"; readonly cause: string }
  | { readonly type: "retired" }
  | { readonly type: "disabled"; readonly diagnostic: string }

const LINKS: readonly [RegExp, (match: RegExpExecArray) => Links][] = [
  [shape(words.disabled(AT, HOLE)), (match) => ({ type: "disabled", diagnostic: match[1]! })],
  [shape(words.disabled(undefined, HOLE)), (match) => ({ type: "disabled", diagnostic: match[1]! })],
  [shape(words.links(undefined)), () => ({ type: "on" })],
  [shape(words.links({ type: "not-joined" })), () => ({ type: "not-joined" })],
  [shape(words.links({ type: "starting", since: AT })), () => ({ type: "starting" })],
  [shape(words.links({ type: "failed", cause: HOLE })), (match) => ({ type: "failed", cause: match[1]! })],
  [
    shape(words.links({ type: "links-off", since: AT, cause: HOLE })),
    (match) => ({ type: "links-off", cause: match[1]! }),
  ],
  [shape(words.links({ type: "links-off", since: AT, cause: "" })), () => ({ type: "links-off", cause: "" })],
  [shape(words.links({ type: "retired", at: AT })), () => ({ type: "retired" })],
]

/** The links line of an own view or `peers` (K 8.1), as K's state; undefined when the text has none. */
export const links = (text: string): Links | undefined => {
  for (const line of lines(text))
    for (const [pattern, read] of LINKS) {
      const match = pattern.exec(line)
      if (match !== null) return read(match)
    }
  return undefined
}

const REFUSALS: readonly [RegExp, Links["type"]][] = [
  [shape(InterlinkText.peer.unready({ type: "not-joined" }, false)), "not-joined"],
  [shape(InterlinkText.peer.unready({ type: "starting", since: AT }, false)), "starting"],
  [shape(InterlinkText.peer.unready({ type: "failed", cause: HOLE }, false)), "failed"],
  [shape(InterlinkText.peer.unready({ type: "links-off", since: AT, cause: HOLE }, false)), "links-off"],
  [shape(InterlinkText.peer.unready({ type: "links-off", since: AT, cause: "" }, false)), "links-off"],
  [shape(InterlinkText.peer.unready({ type: "retired", at: AT }, false)), "retired"],
]

/** The input guard's refusal of a send carrying remote intent (CP 2.15, §7 row y): the state it names, if it is one. */
export const refusal = (text: string): Links["type"] | undefined =>
  REFUSALS.find(([pattern]) => lines(text).some((line) => pattern.test(line)))?.[1]

const ZERO = { scopes: 0, unswept: 0, receipts: 0, pending: 0, open: 0, due: 0, copies: 0 }
const DONE = [1, 7].map((scopes) =>
  shape(
    words
      .completion(AT, true, { ...ZERO, scopes })
      .replace(`(${scopes} scope${scopes === 1 ? "" : "s"} `, `(${HOLE} scope${scopes === 1 ? "" : "s"} `),
  ),
)
const NOT_DONE = shape(
  words.completion(AT, false, { ...ZERO, scopes: 1, unswept: 1 }).replace("1 scope(s) not ended and swept", HOLE),
)

/** `peers`' local completion line after a retirement (CP 2.12): done, not done, or absent. */
export const completion = (text: string): "done" | "not-done" | undefined => {
  if (lines(text).some((line) => DONE.some((pattern) => pattern.test(line)))) return "done"
  if (lines(text).some((line) => NOT_DONE.test(line))) return "not-done"
  return undefined
}

export interface ScopeLine {
  readonly peer: string
  readonly context: string
  readonly state: string
  readonly cause: string | undefined
  readonly swept: boolean
}
const SCOPE = /^- (.+) \(([^()]+)\): (valid|held|ended)(?: \((peer|copy|other)\))?( · not swept)?(?: · .*)?$/

/** `peers`' relationship lines (K's `words.scope`): each listed scope's state, cause and sweep. */
export const scopes = (text: string): readonly ScopeLine[] =>
  lines(text).flatMap((line) => {
    const match = SCOPE.exec(line)
    if (match === null) return []
    return [{ peer: match[1]!, context: match[2]!, state: match[3]!, cause: match[4], swept: match[5] === undefined }]
  })

const ITEMS = shape(words.itemsTitle(HOLE as unknown as number))
/** `peers`' count of items to other services not yet final; undefined when the text has none. */
export const items = (text: string): number | undefined => {
  for (const line of lines(text)) {
    const match = ITEMS.exec(line)
    if (match !== null) return Number(match[1])
  }
  return undefined
}

/** `peers`' item lines (K's `words.item`: "- <kind> <id> to <session> on <peer> · ..."), each item's kind and full ID. */
const ITEM = /^- (\S+) (\S+) to .+ on .+ · /
export const owedItems = (text: string): readonly { readonly kind: string; readonly id: string }[] =>
  lines(text).flatMap((line) => {
    const match = ITEM.exec(line)
    return match === null ? [] : [{ kind: match[1]!, id: match[2]! }]
  })

export type TaskState = "open" | "returned" | "cancelled" | "stopped" | "closed"
export type Delivery = "owed" | "uncertain" | "accepted" | "refused" | "expired" | "withdrawn" | "ended"
const DELIVERIES: readonly Delivery[] = ["owed", "uncertain", "accepted", "refused", "expired", "withdrawn", "ended"]
const recordOf = (delivery: Delivery) =>
  words.record(
    {
      id: HOLE,
      kind: "task",
      peer_session: HOLE,
      task_state: HOLE,
      task_reason: null,
      delivery,
      expires_at: AT,
      admission: null,
      time_created: AT,
      time_closed: null,
      followups: 0,
    } as never,
    HOLE,
  )
const RECORD_HEAD = shape(recordOf("accepted")[0]!)
const RECORD_DELIVERY = DELIVERIES.map(
  (delivery) =>
    [new RegExp(`${shape(recordOf(delivery)[1]!).source.slice(0, -1)}(?: · admission .*)?$`), delivery] as const,
)

/** `session_status`'s record of a task sent to another service (mode `task`): its state and its delivery. */
export const record = (text: string): { readonly state?: TaskState; readonly delivery?: Delivery } => {
  let state: TaskState | undefined
  let delivery: Delivery | undefined
  for (const line of lines(text)) {
    const head = RECORD_HEAD.exec(line)
    if (head !== null && state === undefined) state = head[4]!.split(" ")[0] as TaskState
    const found = RECORD_DELIVERY.find(([pattern]) => pattern.test(line))
    if (found !== undefined && delivery === undefined) delivery = found[1]
  }
  return { ...(state === undefined ? {} : { state }), ...(delivery === undefined ? {} : { delivery }) }
}

/** What the harness waits for while a home runs, read from `session_status`'s text by K's own predicates. */
export type Until =
  | { readonly links: Links["type"] }
  | { readonly completion: "done" }
  /** Every listed scope in that state (an ended one also swept), and, when given, with that cause. */
  | { readonly scopes: "ended" | "held"; readonly cause?: "peer" | "copy" | "other" }
  | { readonly items: number }
  | { readonly task: TaskState }
  | { readonly delivery: Delivery }

/** Whether a polled `session_status` text meets the plan's condition. */
export const meets = (until: Until, text: string) => {
  if ("links" in until) return links(text)?.type === until.links
  if ("completion" in until) return completion(text) === until.completion
  if ("items" in until) return items(text) === until.items
  if ("task" in until) return record(text).state === until.task
  if ("delivery" in until) return record(text).delivery === until.delivery
  const listed = scopes(text)
  return (
    listed.length > 0 &&
    listed.every(
      (line) =>
        line.state === until.scopes &&
        (until.scopes === "held" || line.swept) &&
        (until.cause === undefined || line.cause === until.cause),
    )
  )
}

// --- Judging --------------------------------------------------------------------------------------------------------

class Unmet extends Error {}
class Unjudgeable extends Error {}

interface Judge {
  /** One condition, recorded; the verdict fails here when it does not hold. */
  that(condition: boolean, what: string): void
  /** When `cannot` holds, the run cannot judge what follows: the verdict is inconclusive for `why`. */
  unless(cannot: boolean, why: string): void
  status(name: string): string
  rows(name: string): KRows
  metadata(name: string): Readonly<Record<string, unknown>>
  /** Every recorded call's metadata, by name. */
  calls(): Observation["metadata"]
  fact(name: string): string | number | boolean | null
  /** A recorded call's item ID (`metadata[name].id`). */
  id(name: string): string
  /** A named session's ID (`sessions[name]`). */
  session(name: string): string
  /** A recorded tool call's terminal state and native identity (`tools[name]`). */
  tool(name: string): ToolCall
  out(rows: KRows, id: string): Outbox | undefined
  peerRow(rows: KRows, id: string): PeerRow | undefined
  receipt(rows: KRows, id: string): Receipt | undefined
}

const verdict =
  (name: string, body: (judge: Judge) => void) =>
  (observation: Observation): Verdict => {
    const checks: string[] = []
    const read = new Set<string>()
    const need = <T>(value: T | undefined, what: string): T => {
      if (value === undefined) throw new Unmet(`the run did not record ${what}`)
      return value
    }
    const touch = <T extends { readonly id: string }>(row: T | undefined) => {
      if (row !== undefined) read.add(row.id)
      return row
    }
    const judge: Judge = {
      that: (condition, what) => {
        checks.push(what)
        if (!condition) throw new Unmet(`not met: ${what}`)
      },
      unless: (cannot, why) => {
        if (cannot) throw new Unjudgeable(why)
      },
      status: (key) => need(observation.status[key], `status "${key}"`),
      rows: (key) => need(observation.rows[key], `rows "${key}"`),
      metadata: (key) => need(observation.metadata[key], `metadata "${key}"`),
      calls: () => observation.metadata,
      fact: (key) => need(observation.facts[key], `fact "${key}"`),
      id: (key) => {
        const value = need(observation.metadata[key], `metadata "${key}"`)["id"]
        if (typeof value !== "string") throw new Unmet(`metadata "${key}" has no item ID`)
        return value
      },
      session: (key) => need(observation.sessions?.[key], `session "${key}"`),
      tool: (key) => need(observation.tools?.[key], `tool call "${key}"`),
      out: (rows, id) => touch(rows.outbox.find((row) => row.id === id)),
      peerRow: (rows, id) => touch(rows.peerRows.find((row) => row.id === id)),
      receipt: (rows, id) => touch(rows.receipts.find((row) => row.id === id)),
    }
    const seeded = () => observation.seeded.filter((id) => read.has(id))
    try {
      body(judge)
      return { case: name, pass: true, checks, seeded: seeded() }
    } catch (error) {
      if (error instanceof Unjudgeable)
        return { case: name, pass: false, checks, inconclusive: error.message, seeded: seeded() }
      if (!(error instanceof Unmet)) throw error
      return { case: name, pass: false, checks, reason: error.message, seeded: seeded() }
    }
  }

const scopesWith = (rows: KRows, service: string): readonly Scope[] =>
  rows.scopes.filter((scope) => scope.peer_service === service)
const endedAndSwept = (scope: Scope) => scope.state === "ended" && scope.swept === true

/** §2.20's launch fields on a remote task or start: kind `task`, `task` the item's own ID, the recipient's service. */
const launch = (judge: Judge, name: string, service: string) => {
  const meta = judge.metadata(name)
  judge.that(meta["kind"] === "task" && meta["task"] === meta["id"], `${name}: kind "task", with task = id (§2.20)`)
  judge.that(meta["service"] === service, `${name}: service = the recipient's ServiceID`)
  judge.that(!("recipient" in meta), `${name}: no recipient on a remote send`)
  judge.that(typeof meta["delivery"] === "string", `${name}: delivery recorded apart from the tying fields`)
}

/** A B-side inbound task, closed by its relationship's end (K 3.8 at B). */
const cancelledByEnd = (judge: Judge, rows: KRows, id: string, where: string) => {
  const row = judge.peerRow(rows, id)
  judge.that(
    row?.state === "cancelled" && row.reason === InterlinkPeerScope.RELATIONSHIP_ENDED,
    `${where}: the inbound task ${id} is cancelled, "${InterlinkPeerScope.RELATIONSHIP_ENDED}"`,
  )
}

// --- Tranche 1 ------------------------------------------------------------------------------------------------------

/**
 * K-H-SMOKE, K's part: §2.20's fields on each remote send; both homes `on`; A's task returned, its start accepted
 * with the session B made, its message accepted, its queued task cancelled, nothing in flight; B's receipts accepted;
 * after B's retirement and K-aware boot, every scope of B's ended and swept and its completion line done.
 */
export const smoke = verdict("K-H-SMOKE", (judge) => {
  const a = String(judge.fact("a.service"))
  const b = String(judge.fact("b.service"))
  launch(judge, "task", b)
  launch(judge, "start", b)
  launch(judge, "queued", b)
  const message = judge.metadata("message")
  judge.that(
    message["kind"] === "message" && message["service"] === b && !("recipient" in message) && !("task" in message),
    "message: kind message, B's service, no recipient and no task",
  )
  const back = judge.metadata("return")
  judge.that(
    back["kind"] === "return" && back["task"] === judge.id("task") && back["service"] === a && !("recipient" in back),
    "return (at B): kind return, task = A's task, A's service, no recipient",
  )
  judge.that(links(judge.status("a.linked"))?.type === "on", "A's links line reads on")
  judge.that(links(judge.status("b.linked"))?.type === "on", "B's links line reads on")
  const atA = judge.rows("a")
  const task = judge.out(atA, judge.id("task"))
  judge.that(
    task?.kind === "task" && task.task_state === "returned" && task.return_id !== null,
    "A: the task returned, with its return",
  )
  const start = judge.out(atA, judge.id("start"))
  judge.that(
    start?.kind === "start" && start.delivery === "accepted" && start.peer_session !== null,
    "A: the start accepted, naming the session B made",
  )
  judge.that(judge.out(atA, judge.id("message"))?.delivery === "accepted", "A: the message accepted")
  judge.that(judge.out(atA, judge.id("queued"))?.task_state === "cancelled", "A: the queued task cancelled")
  judge.that(
    atA.outbox.every((row) => row.in_flight === null),
    "A: nothing in flight",
  )
  const atB = judge.rows("b")
  for (const name of ["task", "start", "message", "queued"])
    judge.that(judge.receipt(atB, judge.id(name))?.decision === "accepted", `B: ${name} accepted`)
  judge.that(atB.scopes.length > 0 && atB.scopes.every(endedAndSwept), "B, retired: every scope ended and swept")
  judge.that(links(judge.status("b.retired"))?.type === "retired", "B's links line reads retired")
  judge.that(completion(judge.status("b.retired")) === "done", "B's completion line reads done")
})

/**
 * K-T-COLLECTOR: judged on K-H-SMOKE's run. Every remote launch's metadata ties to its outbox row (kind `task` or
 * `start`, the same service) and to the recipient's accepted receipt; no other remote send carries kind `task`.
 */
export const collector = verdict("K-T-COLLECTOR", (judge) => {
  const homes = [judge.rows("a"), judge.rows("b")]
  const remote = Object.entries(judge.calls()).filter(([, meta]) => typeof meta["service"] === "string")
  judge.that(remote.length > 0, "the run recorded remote sends")
  for (const [name, meta] of remote) {
    const id = String(meta["id"])
    const row = homes.map((rows) => judge.out(rows, id)).find((found) => found !== undefined)
    judge.that(
      row !== undefined && row.peer_service === meta["service"],
      `${name}: its outbox row names the same service`,
    )
    const launched = row!.kind === "task" || row!.kind === "start"
    judge.that((meta["kind"] === "task") === launched, `${name}: kind "task" exactly when it launched`)
    if (launched) {
      judge.that(meta["task"] === id, `${name}: task = id`)
      judge.that(
        homes.some((rows) => judge.receipt(rows, id)?.decision === "accepted"),
        `${name}: the recipient's receipt accepted it`,
      )
    }
  }
})

/** K-FI-NH1 (d), held: a fresh enrolment held at `k.branch.after-storage` starts, refuses remote intent, then links. */
export const nh1Held = verdict("K-FI-NH1 (d) held", (judge) => {
  judge.that(links(judge.status("held.own"))?.type === "starting", "while held: the links line reads starting")
  judge.that(refusal(judge.status("held.send")) === "starting", "while held: a remote send is refused, still starting")
  judge.that(links(judge.status("linked.own"))?.type === "on", "after the release: the links line reads on")
  launch(judge, "after", String(judge.fact("b.service")))
  const atA = judge.rows("a")
  judge.that(
    atA.present.scope && atA.present.receipts && atA.present.outbox && atA.present.peerColumns,
    "A: K's storage complete",
  )
  judge.that(
    atA.outbox.length === 1 && atA.outbox[0]!.id === judge.id("after"),
    "A: the refused send wrote nothing; the later one wrote its one row",
  )
})

/**
 * K-FI-NH1 (d), recovered: the branch fails once, after storage; peer resume's one rerun starts past that cut and K
 * links. Exactly one failure: none would be the plain path, two a failure that could not recover.
 */
export const nh1Recovered = verdict("K-FI-NH1 (d) recovered", (judge) => {
  judge.that(judge.fact("a.storage.failed") === 1, "exactly one failure: the branch's, not the rerun's")
  judge.that(links(judge.status("recovered.own"))?.type === "on", "after the rerun: the links line reads on")
  launch(judge, "recovered", String(judge.fact("b.service")))
  const atA = judge.rows("a")
  judge.that(
    atA.present.scope && atA.present.receipts && atA.present.outbox && atA.present.peerColumns,
    "A: K's storage complete",
  )
  judge.that(atA.outbox.length === 1 && atA.outbox[0]!.id === judge.id("recovered"), "A: the send wrote its one row")
})

/** K-FI-NH1 (d), failing: the branch fails at every attempt; the status says so and native sends still work. */
export const nh1Failed = verdict("K-FI-NH1 (d) failed", (judge) => {
  judge.that(judge.fact("a.prepass.failed") === 2, "both attempts failed: the branch's and peer resume's one rerun")
  judge.that(links(judge.status("failed.own"))?.type === "failed", "the links line reads did not start")
  judge.that(refusal(judge.status("failed.send")) === "failed", "a remote send is refused: did not start")
  const local = judge.metadata("local")
  judge.that(
    local["kind"] === "task" && typeof local["recipient"] === "string" && !("service" in local),
    "a local task still runs natively (recipient, no service)",
  )
  judge.that(judge.rows("a").outbox.length === 0, "A: no outbox row")
})

/**
 * K-FI-NH12 (c): with A `links-off` on an active fact, B's retirement through the helper ends A's scope by A's own
 * reading of the store (the open-relationship check): the scope ended and swept, the inbound task cancelled by the
 * sweep, its one close report recorded `ended`, and nothing to B ever claimed.
 */
export const nh12Ended = verdict("K-FI-NH12 (c)", (judge) => {
  const b = String(judge.fact("b.service"))
  judge.that(links(judge.status("off.own"))?.type === "links-off", "A's links line reads off")
  const atA = judge.rows("a")
  const scope = scopesWith(atA, b)
  judge.that(scope.length === 1 && endedAndSwept(scope[0]!), "A: its scope with B ended and swept")
  const inbound = judge.id("inbound")
  cancelledByEnd(judge, atA, inbound, "A")
  const toB = atA.outbox.filter((row) => row.peer_service === b)
  judge.that(
    toB.some(
      (row) => row.kind === "notice" && row.task === inbound && row.notice_key === "close" && row.delivery === "ended",
    ),
    "A: the task's close report recorded, delivery ended",
  )
  judge.that(
    toB.every((row) => row.attempts === 0),
    "A: nothing to B was claimed",
  )
})

/** K-FI-NH12 (c)'s control: the same links-off span with no retirement ends nothing. */
export const nh12Kept = verdict("K-FI-NH12 (c) control", (judge) => {
  const b = String(judge.fact("b.service"))
  judge.that(links(judge.status("off.own"))?.type === "links-off", "A's links line reads off")
  const atA = judge.rows("a")
  const scope = scopesWith(atA, b)
  judge.that(scope.length === 1 && scope[0]!.state === "valid", "A: its scope with B still valid")
  judge.that(judge.peerRow(atA, judge.id("inbound"))?.state === "open", "A: the inbound task still open")
})

/**
 * K-FI-NH12 (f), with (d): while A is `links-off` on an active fact, B's new task gets no receipt at A; A's return and
 * its Stop's report are written `owed` and not claimed. At A's next linked boot each is delivered and taken once: one
 * item under one ID, one acceptance at B, both under A's item ID. Its attempts are not one by design: an attempt B
 * answers with no decision (`deferred` because every home on this computer shares N's store guard and B's read found
 * it held, `receive.ts:330`), one A's own dial refuses before any byte (`notSent`), or one whose reply was lost (N's
 * `unknown`) is tried again under the same ID, on the schedule or as soon as N reports B reachable (`reconcile.ts`
 * `forward`, K 4.1), and B decides the ID once.
 */
export const nh12Deferred = verdict("K-FI-NH12 (f)", (judge) => {
  judge.that(links(judge.status("off.own"))?.type === "links-off", "A's links line reads off")
  const [returned, stopped, late] = [judge.id("t1"), judge.id("t2"), judge.id("t3")]
  const reports = (rows: KRows, task: string, kind: "return" | "notice") =>
    rows.outbox.filter(
      (row) => row.task === task && row.kind === kind && (kind === "return" || row.notice_key === "close"),
    )
  const report = (rows: KRows, task: string, kind: "return" | "notice") => reports(rows, task, kind)[0]
  const off = judge.rows("a.off")
  judge.that(judge.receipt(off, late) === undefined, "while off: no receipt at A for B's new task")
  for (const [task, kind] of [
    [returned, "return"],
    [stopped, "notice"],
  ] as const) {
    const row = report(off, task, kind)
    judge.that(row?.delivery === "owed" && row.attempts === 0, `while off: A's ${kind} for ${task} owed, not claimed`)
  }
  const after = judge.rows("a")
  const atB = judge.rows("b")
  for (const [task, kind] of [
    [returned, "return"],
    [stopped, "notice"],
  ] as const) {
    const items = reports(after, task, kind)
    const row = items[0]
    judge.that(
      items.length === 1 &&
        row!.delivery === "accepted" &&
        row!.attempts >= 1 &&
        row!.in_flight === null &&
        row!.decided_at !== null &&
        row!.last_attempt_at !== null &&
        row!.decided_at >= row!.last_attempt_at,
      `after relinking: A's ${kind} for ${task} one item, its acceptance recorded at or after the last attempt (${row?.attempts ?? 0} attempts)`,
    )
  }
  judge.that(judge.out(atB, returned)?.task_state === "returned", "B: the first task reads returned")
  judge.that(judge.out(atB, stopped)?.task_state === "stopped", "B: the second task reads stopped")
  judge.that(judge.out(atB, late)?.delivery === "accepted", "B: its task sent while A was off was then taken")
  // t2's close at B, in either designed order (K 4.4, 5.3), as K-CTL-6's at A: A's relink gives B a new contact, and
  // a reconcile round may answer t2 from A's stored Stop before A's report lands; the report is then passive, about an
  // earlier state (`peer/merge.ts:295-300`). B holds the report under its own ID (`peer/receive.ts:1374-1405`), and
  // every text and marker is native's, by ID: B's caller ran a turn, and promotion clears a row's `payload`. A round's
  // notice is filed under its page's first task, which may be t1 (`peer/reconcile.ts:313-326`), so it is found by
  // its text.
  const sent = report(after, stopped, "notice")!
  const received = judge.peerRow(atB, sent.id)
  judge.that(
    received?.kind === "notice" &&
      received.notice === "stopped" &&
      received.task === stopped &&
      says(atB, received.id, CTL6.closedOn(stopped)),
    "B: A's report recorded under its own ID, and native holds its text: t2 was stopped on A",
  )
  const rounds = atB.localRows.filter(
    (row) => row.kind === "notice" && row.notice === "delivery" && says(atB, row.id, CTL6.closedThere(stopped)),
  )
  if (rounds.length === 0)
    judge.that(
      !says(atB, received!.id, CTL6.earlier),
      "B, report first: A's report closed t2's view and woke the caller (no history label); no reconcile round closed it",
    )
  else
    judge.that(
      rounds.length === 1 &&
        says(atB, rounds[0]!.id, CTL6.reconciled) &&
        atB.native[rounds[0]!.id]?.stored === false &&
        rounds[0]!.time_created <= received!.time_created &&
        says(atB, received!.id, CTL6.earlier),
      "B, reconcile first: one round on A's new contact closed t2's view and woke the caller; A's report then arrived passive, about an earlier state",
    )
  // Taken once, whatever A's attempts: B decides an item's ID once and holds one row for that close, and both carry A's
  // item ID, as the product writes them in one transaction (`peer/receive.ts:1373-1405`: the row under `item.id`, the
  // acceptance with `rowID: item.id`). A duplicate notice would be a second ID; a row under another ID is not A's item.
  for (const [task, kind] of [
    [returned, "return"],
    [stopped, "notice"],
  ] as const) {
    const row = report(after, task, kind)!
    const taken = judge.receipt(atB, row.id)
    const rows = atB.peerRows.filter(
      (input) =>
        input.task === task &&
        input.kind === kind &&
        input.sender_session === null &&
        (kind === "return" || input.notice === "stopped"),
    )
    judge.that(
      taken?.decision === "accepted" && taken.row_id === row.id && rows.length === 1 && rows[0]!.id === row.id,
      `B: A's ${kind} for ${task} taken once: one acceptance and one row, both under A's item ID`,
    )
  }
})

/**
 * K-FI-NH7 with BARRIER and H2a, the commit side: a decision held at `k.tx.before-commit` while the helper retires
 * the peer. N's guard is held from A's validity read to its commit, and the helper's publication is one try at it:
 * busy under the hold, published by its retry after the witnessed commit. The decision is ordered before the end;
 * the end's sweep then cancels the task.
 */
export const barrierCommit = verdict("K-FI-NH7 / BARRIER / H2a: commit", (judge) => {
  const b = String(judge.fact("b.service"))
  judge.that(
    judge.fact("helper.result") === "busy",
    "under A's held decision the helper's publication answered busy: N's guard is held to the commit",
  )
  judge.that(
    judge.fact("helper.retried.result") === "retired",
    "after A's commit the helper's retry published the retirement",
  )
  const atA = judge.rows("a")
  const id = judge.id("t")
  const receipt = judge.receipt(atA, id)
  judge.that(receipt?.decision === "accepted", "A: the held decision committed, accepted")
  const scope = scopesWith(atA, b)
  judge.that(scope.length === 1 && endedAndSwept(scope[0]!), "A: its scope with B ended and swept")
  judge.that(
    receipt!.time_decided !== null && scope[0]!.since !== null && receipt!.time_decided <= scope[0]!.since,
    "A: the decision is ordered before the end",
  )
  cancelledByEnd(judge, atA, id, "A")
})

/**
 * The same, the interrupt side: the decision interrupted inside the span rolls back, and the guard is released. A,
 * live, learns the end through its own open-relationship check: the warm task its holder kept open is cancelled.
 */
export const barrierInterrupt = verdict("K-FI-NH7 / BARRIER / H2a: interrupt", (judge) => {
  const b = String(judge.fact("b.service"))
  judge.that(judge.fact("helper.result") === "retired", "the helper published: the guard was released")
  const atA = judge.rows("a")
  const id = judge.id("t")
  judge.that(judge.receipt(atA, id) === undefined, "A: no receipt for the interrupted decision")
  judge.that(judge.peerRow(atA, id) === undefined, "A: no row for it")
  const scope = scopesWith(atA, b)
  judge.that(scope.length === 1 && endedAndSwept(scope[0]!), "A: its scope with B ended and swept")
  cancelledByEnd(judge, atA, judge.id("warm"), "A")
})

/**
 * K-FI-S83: A leaves while B is unreachable. B, read before its own boot, still holds the relationship; A's own
 * completion is done; B ends it only when its own N tells it, then cancels the task and holds nothing unfinished.
 */
export const leaveOffline = verdict("K-FI-S83", (judge) => {
  const a = String(judge.fact("a.service"))
  const id = judge.id("t")
  const before = judge.rows("b.before")
  judge.that(scopesWith(before, a)[0]?.state === "valid", "B, before its boot: the relationship still valid")
  judge.that(judge.peerRow(before, id)?.state === "open", "B, before its boot: the task still open")
  judge.that(links(judge.status("a.peers"))?.type === "retired", "A's links line reads retired")
  judge.that(completion(judge.status("a.peers")) === "done", "A's completion line reads done")
  const atA = judge.rows("a")
  judge.that(atA.scopes.length > 0 && atA.scopes.every(endedAndSwept), "A: every scope ended and swept")
  const task = judge.out(atA, id)
  judge.that(
    task?.task_state === "closed" && task.task_local === "relationship-ended",
    "A: its task closed, relationship ended",
  )
  const atB = judge.rows("b")
  const scope = scopesWith(atB, a)
  judge.that(scope.length === 1 && endedAndSwept(scope[0]!), "B, after its boot: the relationship ended and swept")
  cancelledByEnd(judge, atB, id, "B")
  judge.that(
    atB.outbox
      .filter((row) => row.peer_service === a)
      .every((row) => row.delivery !== "owed" && row.delivery !== "uncertain" && row.in_flight === null),
    "B: nothing to A unfinished or in flight",
  )
})

/**
 * K-FI-END-COPY-OWNER: a copy of B, enrolled afresh, ends every inherited scope `copy`, closes its copy of the task,
 * and records no report and sends nothing; the original B returns the task, and A reads it returned.
 */
export const copyOwner = verdict("K-FI-END-COPY-OWNER", (judge) => {
  const [a, b, copy] = [judge.fact("a.service"), judge.fact("b.service"), judge.fact("copy.service")]
  judge.that(copy !== b, "the copy has its own ServiceID")
  const id = judge.id("t")
  const atCopy = judge.rows("copy")
  judge.that(
    atCopy.scopes.length > 0 && atCopy.scopes.every((scope) => endedAndSwept(scope) && scope.end_cause === "copy"),
    "the copy: every inherited scope ended (copy) and swept",
  )
  cancelledByEnd(judge, atCopy, id, "the copy")
  judge.that(
    atCopy.outbox.every((row) => row.kind !== "notice" && row.attempts === 0),
    "the copy: no report recorded and nothing sent",
  )
  const back = judge.metadata("return")
  judge.that(
    back["kind"] === "return" && back["task"] === id && back["service"] === a,
    "the original B returned the task",
  )
  judge.that(
    scopesWith(judge.rows("b"), String(a))[0]?.state === "valid",
    "the original B: the relationship still valid",
  )
  const task = judge.out(judge.rows("a"), id)
  judge.that(task?.task_state === "returned" && task.return_id !== null, "A: its task returned, by B's return")
})

/**
 * K-FI-NH10: a full copy of A runs `links-off`: nothing ended, it sends nothing, and its owed item expires unexposed
 * ("not delivered"). The original A's own attempts at the stopped B, made before the copy, are the copy's inheritance,
 * not its sending. Each home tells its caller of the expiry in its own words: the copy names its links being off, A its
 * last attempt. After its fresh enrolment every inherited scope ends `copy` and nothing is sent; the original A keeps
 * its relationship.
 */
export const copyHeld = verdict("K-FI-NH10", (judge) => {
  const b = String(judge.fact("b.service"))
  judge.that(links(judge.status("copy.off.own"))?.type === "links-off", "the copy's links line reads off")
  const [held, owed] = [judge.id("inbound"), judge.id("owed")]
  const off = judge.rows("copy.off")
  judge.that(
    off.scopes.length > 0 && off.scopes.every((scope) => scope.state === "valid"),
    "the copy, off: nothing ended",
  )
  const item = judge.out(off, owed)
  const copied = judge.out(judge.rows("a.copied"), owed)
  judge.that(
    item?.delivery === "expired" && item.task_state === "closed" && item.task_local === "not-delivered",
    'the copy, off: the owed item expired unexposed, its view closed "not delivered"',
  )
  judge.that(
    copied?.delivery === "owed" && item?.attempts === copied.attempts,
    "the copy, off: it sent nothing (its attempts are the original's at the copy)",
  )
  judge.that(judge.peerRow(off, held)?.state === "open", "the copy, off: the inbound task untouched")
  // A home started after the item's period ended tells of it in the restart form, which names neither cause.
  const ends = copied?.expires_at ?? 0
  judge.unless(
    ends < Number(judge.fact("a.started")) || ends < Number(judge.fact("copy.started")),
    "a home started after the owed item's period ended, so its notice may take the restart form: inconclusive, rerun",
  )
  judge.that(
    judge.fact("copy.expiry") === 1 && judge.fact("copy.expiry.off") === 1,
    "the copy: one expiry notice, naming its links off",
  )
  judge.that(
    judge.fact("a.expiry") === 1 && judge.fact("a.expiry.last") === 1 && judge.fact("a.expiry.off") === 0,
    "the original A: one expiry notice, naming its last attempt, not links off",
  )
  judge.that(judge.fact("copy.service") !== judge.fact("a.service"), "the enrolled copy has its own ServiceID")
  const atCopy = judge.rows("copy")
  judge.that(
    atCopy.scopes.length > 0 && atCopy.scopes.every((scope) => endedAndSwept(scope) && scope.end_cause === "copy"),
    "the enrolled copy: every inherited scope ended (copy) and swept",
  )
  judge.that(
    atCopy.outbox.every((row) => row.attempts === off.outbox.find((was) => was.id === row.id)?.attempts),
    "the enrolled copy: nothing sent",
  )
  const atA = judge.rows("a")
  judge.that(scopesWith(atA, b)[0]?.state === "valid", "the original A: its relationship still valid")
  judge.that(judge.peerRow(atA, held)?.state === "open", "the original A: the inbound task still open")
})

// --- Tranche 2 -------------------------------------------------------------------------------------------------------

/** K-H-RETRY's tolerance: the harness's receipt of the guard's release against K's claim time, both epoch ms. */
export const RETRY_SLACK_MS = 1_500
const PENDING_CANCEL = shape(InterlinkText.peer.withdrawn.requested(HOLE, HOLE))
const pendingCancel = (text: string) => lines(text).some((line) => PENDING_CANCEL.test(line))
const kindOf = (value: unknown) => (value as { readonly kind?: unknown } | null)?.kind
const reportsFor = (rows: KRows, task: string) =>
  rows.outbox.filter((row) => row.kind === "notice" && row.notice_key === "close" && row.task === task)

/** A cancel of the queued task, answered: A's one cancel item accepted, B's receipt and row cancelled, A told. */
const cancelLanded = (judge: Judge) => {
  const queued = judge.id("queued")
  const atA = judge.rows("a")
  const items = atA.outbox.filter((row) => row.kind === "cancel" && row.task === queued)
  judge.that(items.length === 1, "A: one cancel item for the queued task")
  const cancel = judge.out(atA, items[0]!.id)!
  judge.that(cancel.delivery === "accepted", "A: the cancel accepted")
  judge.that(judge.out(atA, queued)?.task_state === "cancelled", "A: the queued task reads cancelled")
  const atB = judge.rows("b")
  const receipt = judge.receipt(atB, cancel.id)
  judge.that(
    receipt?.decision === "accepted" && kindOf(receipt.result) === "cancelled",
    "B: the cancel's receipt accepted, cancelled",
  )
  judge.that(judge.peerRow(atB, queued)?.state === "cancelled", "B: the queued task cancelled")
  judge.that(judge.status("cancel.notice").includes(queued), "A: the separate notice names the queued task")
  return cancel
}

/**
 * K-H-RETRY: with N's guard held, the cancel's inline claim reads busy and commits no attempt, so the tool answers
 * with the pending acknowledgement; after the release the worker's next reread step claims it, within one step
 * (`rereadEveryMs`), and it lands as the inline one does.
 */
export const retryPending = verdict("K-H-RETRY", (judge) => {
  const [held, released] = [Number(judge.fact("guard.held.at")), Number(judge.fact("guard.released.at"))]
  judge.that(held < released, "the guard's receipts: held, then released")
  judge.that(pendingCancel(judge.status("cancel")), "the cancel's own answer is the pending acknowledgement")
  const cancel = cancelLanded(judge)
  judge.that(cancel.attempts === 1, "A: one attempt; the inline claim read busy and committed none")
  const claimed = cancel.last_attempt_at ?? 0
  judge.that(claimed >= released - RETRY_SLACK_MS, "A: claimed only after the guard was released")
  judge.that(
    claimed - released <= peerDefaults.rereadEveryMs + RETRY_SLACK_MS,
    `A: the retry landed within one reread step (${peerDefaults.rereadEveryMs} ms, +${RETRY_SLACK_MS} ms) of the release`,
  )
})

/** K-H-RETRY's control: no holder, so the inline claim takes the cancel and the tool answers with its outcome. */
export const retryInline = verdict("K-H-RETRY control", (judge) => {
  const answer = judge.status("cancel")
  judge.that(!pendingCancel(answer) && answer.includes("Cancel of"), "the cancel's own answer is its outcome (inline)")
  judge.that(cancelLanded(judge).attempts === 1, "A: the inline attempt was the one attempt")
})

const deliveryNotices = (rows: KRows, item: string) =>
  rows.localRows.filter((row) => row.kind === "notice" && row.notice === "delivery" && row.task === item)

/**
 * K-H-PASSIVE: a message whose first counted attempt was answered `notSent` before any byte and whose retry was
 * accepted: A stores one passive delivery notice (`wake` false) that the message's row names (`told`).
 */
export const passiveHeld = verdict("K-H-PASSIVE", (judge) => {
  const id = judge.id("note")
  const atA = judge.rows("a")
  const note = judge.out(atA, id)
  judge.that(
    note?.kind === "message" && note.delivery === "accepted" && note.attempts === 2,
    "A: the message accepted on its second attempt",
  )
  const stored = deliveryNotices(atA, id)
  judge.that(stored.length === 1 && stored[0]!.admitted !== "withdrawn", "A: one delivery notice for it")
  // Passive by native's own record, by the notice's ID: its stored-notice marker (`il/rows.ts:609`), which promotion
  // keeps; the row's `payload.wake` does not survive it.
  judge.that(
    atA.native[stored[0]!.id]?.stored === true && note!.told === stored[0]!.id,
    "A: the notice is passive (no wake), and the message's row names it (told)",
  )
  judge.that(judge.fact("delivered.count") === 1, "the session holds that one notice")
  judge.that(judge.receipt(judge.rows("b"), id)?.decision === "accepted", "B: the message's receipt accepted")
})

/** K-H-PASSIVE's control: accepted at its first attempt, so no passive notice is written. */
export const passiveFirst = verdict("K-H-PASSIVE control", (judge) => {
  const id = judge.id("note")
  const atA = judge.rows("a")
  const note = judge.out(atA, id)
  judge.that(note?.delivery === "accepted" && note.attempts === 1, "A: the message accepted at its first attempt")
  judge.that(deliveryNotices(atA, id).length === 0 && note!.told === null, "A: no delivery notice")
  judge.that(judge.fact("delivered.count") === 0, "the session holds no such notice")
})

/** R-PENDING-START's state at the recipient: the start's receipt `pending`, its row reserved, never created. */
const reservedStart = (judge: Judge, rows: KRows, id: string, where: string) => {
  const receipt = judge.receipt(rows, id)
  const row = judge.peerRow(rows, id)
  judge.that(receipt?.decision === "pending" && receipt.kind === "start", `${where}: the start's receipt pending`)
  judge.that(
    row?.created === true && row.created_at === null && row.admitted === "pending" && row.state === "open",
    `${where}: the start reserved, no session, its input pending`,
  )
}
const waiting = (judge: Judge, rows: KRows, id: string, where: string) => {
  judge.that(judge.receipt(rows, id)?.decision === "accepted", `${where}: the message's receipt accepted`)
  judge.that(judge.peerRow(rows, id)?.admitted === "pending", `${where}: the message waits, pending`)
}
const withdrawnByEnd = (judge: Judge, rows: KRows, id: string, where: string) => {
  const row = judge.peerRow(rows, id)
  judge.that(
    row?.admitted === "withdrawn" && row.admitted_reason === InterlinkPeerScope.RELATIONSHIP_ENDED,
    `${where}: ${id} withdrawn, "${InterlinkPeerScope.RELATIONSHIP_ENDED}"`,
  )
}
const tombstoned = (judge: Judge, rows: KRows, id: string, where: string) =>
  judge.that(
    judge.receipt(rows, id)?.decision === "tombstone" && judge.peerRow(rows, id)?.created_at === null,
    `${where}: the start settled tombstone; no session was ever created`,
  )
const sweptWith = (judge: Judge, rows: KRows, service: string, where: string, cause?: "other" | "copy") => {
  const scope = scopesWith(rows, service)
  judge.that(
    scope.length === 1 && endedAndSwept(scope[0]!) && (cause === undefined || scope[0]!.end_cause === cause),
    `${where}: its scope ended${cause === undefined ? "" : ` (${cause})`} and swept`,
  )
}

/**
 * K-FI-S72: A's retirement persisted while B was down, with an accepted message waiting and a reserved start at B.
 * B's boot ends the scope before anything waiting runs: the message withdrawn, the start a tombstone, no session.
 */
export const s72 = verdict("K-FI-S72", (judge) => {
  const a = String(judge.fact("a.service"))
  const [m, s] = [judge.id("m"), judge.id("s")]
  const before = judge.rows("b.before")
  waiting(judge, before, m, "B, before")
  reservedStart(judge, before, s, "B, before")
  judge.that(judge.fact("retirement.result") === "retired", "the helper retired A while B was down")
  const atB = judge.rows("b")
  withdrawnByEnd(judge, atB, m, "B")
  tombstoned(judge, atB, s, "B")
  sweptWith(judge, atB, a, "B")
})

/**
 * K-FI-S72, the fence committed before a crash: the next boot sweeps the ended scope. The open inbound task T, waiting
 * like the message, is what arms B's check, so B reads the end while live.
 */
export const s72Fenced = verdict("K-FI-S72 fenced", (judge) => {
  const a = String(judge.fact("a.service"))
  const [m, t] = [judge.id("m"), judge.id("t")]
  const fenced = judge.rows("b.fenced")
  waiting(judge, fenced, m, "B, killed after the fence")
  const task = judge.peerRow(fenced, t)
  judge.that(
    task?.kind === "task" && task.admitted === "pending" && task.state === "open",
    "B, killed after the fence: T open, its input pending",
  )
  const scope = scopesWith(fenced, a)
  judge.that(
    scope.length === 1 && scope[0]!.state === "ended" && scope[0]!.swept !== true,
    "B, killed after the fence: its scope ended, not swept",
  )
  const atB = judge.rows("b")
  withdrawnByEnd(judge, atB, m, "B")
  withdrawnByEnd(judge, atB, t, "B")
  cancelledByEnd(judge, atB, t, "B")
  sweptWith(judge, atB, a, "B")
})

/** K-FI-S72's control: no retirement, so B's boot admits the message and prepares the start. */
export const s72Kept = verdict("K-FI-S72 control", (judge) => {
  const a = String(judge.fact("a.service"))
  const [m, s] = [judge.id("m"), judge.id("s")]
  const before = judge.rows("b.before")
  waiting(judge, before, m, "B, before")
  reservedStart(judge, before, s, "B, before")
  const atB = judge.rows("b")
  const message = judge.peerRow(atB, m)
  judge.that(message?.admitted === "admitted" || message?.admitted === "read", "B: the message admitted")
  judge.that(
    judge.receipt(atB, s)?.decision === "accepted" && judge.peerRow(atB, s)?.created_at !== null,
    "B: the start prepared: its session created, its receipt accepted",
  )
  judge.that(scopesWith(atB, a)[0]?.state === "valid", "B: its scope still valid")
})

/**
 * K-FI-S74: A links while a native first preparation is still held past the shortened stage bound; the peer start
 * pending at the same boot is prepared from `classified`, beside it, by K's worker in its own fiber: its session is
 * seen while the native start's first prompt is still held, not after the stage let that prompt go. Below `classified`
 * (K's branch held at its prepass's cut) the stage passes the peer start without preparing it and holds the native
 * start's first prompt in the hook; a run where the stage holds the peer start instead fails.
 */
export const s74 = verdict("K-FI-S74", (judge) => {
  const peer = judge.id("peer")
  const before = judge.rows("a.before")
  reservedStart(judge, before, peer, "A, before")
  const local = before.localRows.filter(
    (row) => row.kind === "task" && row.created && row.admitted === "pending" && row.state === "open",
  )
  judge.that(local.length === 1, "A, before: the native local start reserved, its first prompt not admitted")
  const release = Number(judge.fact("release"))
  const entered = judge.fact("local.held.entered")
  judge.that(
    judge.fact("local.held.hooked") === true &&
      judge.fact("local.held.prompted") === false &&
      typeof entered === "number" &&
      entered < release,
    "below classified, the native start's first prompt held in the hook before K's branch went on",
  )
  judge.that(judge.fact("peer.held.exists") === false, "below classified, the peer start not prepared")
  judge.that(links(judge.status("linked.own"))?.type === "on", "A linked")
  judge.that(
    judge.fact("local.linked.hooked") === true && judge.fact("local.linked.prompted") === false,
    "when A linked, the native start's prompt was still held in the hook",
  )
  judge.that(
    judge.fact("local.after.prompted") === true &&
      judge.fact("peer.after.exists") === true &&
      judge.fact("peer.after.prompted") === true,
    "afterwards both first prompts landed",
  )
  const atA = judge.rows("a")
  judge.that(judge.receipt(atA, peer)?.decision === "accepted", "A: the peer start's receipt accepted")
  // Native's session-created time (`il/projectors.ts:94`), stamped at the creation: no session was made before the
  // release, which closes the gap between the held probe and the release's clock.
  const created = judge.peerRow(atA, peer)?.created_at ?? null
  judge.that(created !== null && created >= release, "A: the peer start prepared after K's branch went on")
  // S74's claim, witnessed rather than inferred from times: the peer start's session existed at a reading taken before
  // the native start's prompt was read still held in the hook, so the session was made before that prompt landed. The
  // native row's `time_admitted` cannot show this: the presence settler stamps it when it runs (`il/rows.ts:97-101`),
  // which can be after the landing.
  judge.that(
    judge.fact("peer.linked.exists") === true &&
      judge.fact("local.linked.hooked") === true &&
      judge.fact("local.linked.prompted") === false,
    "the peer start's session made while the native start's first prompt was still held in the hook",
  )
})

/**
 * K-FI-S75: a Stop's close committed before a crash; at the next boot its report is written before `linked` and sent
 * after, a remote send before `linked` is refused and writes nothing, and the same send then succeeds.
 */
export const s75 = verdict("K-FI-S75", (judge) => {
  const a = String(judge.fact("a.service"))
  const t = judge.id("t")
  judge.that(refusal(judge.status("pre")) === "starting", "before linked: the remote send refused, still starting")
  const post = judge.metadata("post")
  judge.that(post["kind"] === "message" && post["service"] === a, "after linked: the same send made")
  const atB = judge.rows("b")
  judge.that(judge.peerRow(atB, t)?.state === "stopped", "B: T stopped")
  const reports = reportsFor(atB, t)
  judge.that(reports.length === 1, "B: exactly one close report for the stopped task")
  // The witness, read by B while its resume gate held (its links still starting): its `peers` listed T's one close
  // report, owed, by the report's ID. That read sees committed rows only (it waits on the one connection permit), so
  // the report was committed before linked. The report's `time_created` cannot show this: it is sampled before
  // `k.report.before-write` and the write's transaction (`peer/outbox.ts:226-259`).
  const held = judge.status("b.held.peers")
  const listed = owedItems(held)
  judge.that(
    links(held)?.type === "starting" &&
      listed.length === 1 &&
      listed[0]!.kind === "notice" &&
      listed[0]!.id === reports[0]!.id,
    "B, its resume gate held (links starting): its peers listed T's one close report owed, so the report was committed before linked",
  )
  judge.that(
    reports[0]!.delivery === "accepted" && reports[0]!.attempts === 1,
    "B: the report sent once after linked, accepted",
  )
  const taken = judge.receipt(judge.rows("a"), reports[0]!.id)
  judge.that(
    taken?.decision === "accepted" && taken.row_id === reports[0]!.id,
    "A: its receipt for that report accepted, under the report's ID, its row the report's",
  )
  const messages = atB.outbox.filter((row) => row.kind === "message" && row.peer_service === a)
  judge.that(
    messages.length === 1 && messages[0]!.id === post["id"],
    "B: the refused send wrote nothing; the later one its one row",
  )
  judge.that(judge.out(judge.rows("a"), t)?.task_state === "stopped", "A: its task reads stopped")
})

/** The native message killed after its enqueue, settled by the stage, its wake run (a.y read it). */
const wakeRan = (judge: Judge) => {
  const wake = judge.rows("a").localRows.filter((row) => row.kind === "message")
  judge.that(
    wake.length === 1 && wake[0]!.admitted === "read",
    "A: the native message settled at boot and its wake ran (read)",
  )
}

/** K-FI-RK2c: K's branch fails once at the prepass's cut beside native recovery; the rerun links; the wake runs. */
export const rk2cOnce = verdict("K-FI-RK2c", (judge) => {
  judge.that(judge.fact("a.k.branch.after-prepass.fail") === 1, "K's branch failed once")
  judge.that(links(judge.status("linked.own"))?.type === "on", "the rerun linked")
  wakeRan(judge)
})

/** K-FI-RK2c, failing every time: K stays failed; the native wake runs all the same. */
export const rk2cEvery = verdict("K-FI-RK2c every", (judge) => {
  judge.that(judge.fact("a.k.branch.after-prepass.fail") === 2, "K's branch and its rerun both failed")
  judge.that(links(judge.status("failed.own"))?.type === "failed", "the links line reads did not start")
  wakeRan(judge)
})

/** K-FI-RK2c's resume step (CP-ocp-113 slice 8's F1): links off for the boot with a safe cause; the wake runs. */
export const rk2cResume = verdict("K-FI-RK2c resume step", (judge) => {
  judge.that(judge.fact("a.k.resume.before-gate.fail") === 1, "peer resume failed once")
  const off = links(judge.status("off.own"))
  judge.that(
    off?.type === "links-off" && off.cause === InterlinkText.peer.resumeFailed,
    `the links line reads off: "${InterlinkText.peer.resumeFailed}"`,
  )
  judge.that(refusal(judge.status("send")) === "links-off", "a remote send is refused: links off")
  wakeRan(judge)
})

/** K-FI-RK2c, shutdown with K's branch held: the stop interrupts both, gracefully; the wake ran first. */
export const rk2cShutdown = verdict("K-FI-RK2c shutdown", (judge) => {
  judge.that(judge.fact("a.stop") === "graceful", "the stop with K's branch held exited within the graceful bound")
  wakeRan(judge)
})

/** R1M1: A told once that its task returned and the return was not delivered; nothing re-sent, B's return expired. */
const toldOnce = (judge: Judge) => {
  const t = judge.id("t")
  const told = judge.status("told")
  judge.that(told.includes(t) && told.includes("but its return was not delivered"), "A told: returned, return lost")
  judge.that(judge.fact("told.count") === 1, "A told exactly once")
  const atA = judge.rows("a")
  const row = judge.out(atA, t)
  judge.that(row?.task_state === "returned" && row.reconciled_at !== null, "A: its task returned, by one reconcile")
  judge.that(row!.attempts === 1 && atA.outbox.length === 1, "A: nothing re-sent and no new item")
  const back = judge.out(judge.rows("b"), judge.id("back"))
  judge.that(
    back?.kind === "return" && back.delivery === "expired" && back.attempts === 0,
    "B: its return expired, never sent",
  )
}

/** B's endpoint before and after, as its child witnessed each boot's issued listener. */
const endpoints = (judge: Judge) => {
  const [before, after] = [judge.fact("b.endpoint.before"), judge.fact("b.endpoint.after")]
  judge.that(
    typeof before === "string" && before !== "" && typeof after === "string" && after !== "",
    "B's endpoint witnessed before and after",
  )
  return { before, after }
}

/**
 * B's restart gave it the ordinary new contact: a new endpoint (and with it a new incarnation). An equal pair is a
 * chance port reuse, the same-endpoint case, which 1a tests at the D level (`peer/contact.test.ts`): rerun.
 */
const newContact = (judge: Judge) => {
  const { before, after } = endpoints(judge)
  judge.that(before !== after, "B's restart took a new endpoint (an equal pair is the D-level case: rerun)")
}

/**
 * K-FI-R1M1, the restart side: B's restart gives it a new contact, and A's minute check marks one round for it. A's
 * sampled contact has no read surface in 1a; its one round, told once, is the evidence that A saw the change.
 */
export const r1m1 = verdict("K-FI-R1M1 restart", (judge) => {
  judge.that(judge.fact("b.off") === true, "B's dispatch went off (N1)")
  newContact(judge)
  toldOnce(judge)
})

const noRound = (judge: Judge) => {
  const b = String(judge.fact("b.service"))
  judge.that(judge.fact("rounds") === 0, "A: no reconcile notice")
  judge.that(scopesWith(judge.rows("a"), b)[0]?.reconcile_due === null, "A: no round due")
}

/** R1M1's control: no candidate (A holds no open task), so B's new contact marks no round. */
export const r1m1NoCandidate = verdict("K-FI-R1M1 no candidate", (judge) => {
  newContact(judge)
  noRound(judge)
})

/** R1M1's control: no change (B never restarted, its endpoint the same), so A's checks mark no round. */
export const r1m1NoChange = verdict("K-FI-R1M1 no change", (judge) => {
  const { before, after } = endpoints(judge)
  judge.that(before === after, "B kept its contact: one boot, one endpoint")
  noRound(judge)
  judge.that(judge.out(judge.rows("a"), judge.id("t"))?.reconciled_at === null, "A: its task never reconciled")
})

/**
 * K-FI-END-RESTART-GRACE, the known side: A restarts inside the grace with U's period ended and B's end in the store.
 * A's own reading ends the scope first, so U is never claimed again; T closes `relationship ended`; the cause is A's
 * own N's end (`other`).
 */
export const grace = verdict("K-FI-END-RESTART-GRACE", (judge) => {
  const b = String(judge.fact("b.service"))
  const [t, u] = [judge.id("t"), judge.id("u")]
  const restart = Number(judge.fact("a.restart.at"))
  const before = judge.out(judge.rows("a.before"), u)
  judge.that(before?.delivery === "owed", "A, before: U owed")
  judge.that(
    before!.expires_at < restart && restart - before!.expires_at < peerDefaults.restartGraceMs,
    "U's period ended while A was down, and A restarted inside the grace",
  )
  const atA = judge.rows("a")
  const after = judge.out(atA, u)
  judge.that(
    after?.delivery === "ended" && after.attempts === before!.attempts && after.grace_attempt === null,
    "A: U ended, never claimed again (no grace attempt)",
  )
  const task = judge.out(atA, t)
  judge.that(
    task?.task_state === "closed" && task.task_local === "relationship-ended",
    "A: T closed, relationship ended",
  )
  sweptWith(judge, atA, b, "A", "other")
})

/** K-FI-NH11 (h): N's dispatch lost at `k.open.before-cut`: K never links; links off with N's cause; nothing written. */
export const nh11h = verdict("K-FI-NH11 (h)", (judge) => {
  judge.that(judge.fact("a.off") === true, "A's dispatch went off while K was held at its last cut (N1)")
  judge.that(links(judge.status("held.own"))?.type === "starting", "while held: starting, not on")
  const off = links(judge.status("off.own"))
  judge.that(off?.type === "links-off" && off.cause !== "", "after the release: links off, with N's cause")
  judge.that(refusal(judge.status("send")) === "links-off", "a remote send is refused: links off")
  judge.that(judge.rows("a").outbox.length === 0, "A: nothing written or claimed")
})

/** K-FI-NH11 (i): a decision held at its gate while B's dispatch goes off writes nothing. */
export const nh11i = verdict("K-FI-NH11 (i)", (judge) => {
  judge.that(judge.fact("b.off") === true, "B's dispatch went off while its decision was held (N1)")
  const t = judge.id("t")
  const atB = judge.rows("b")
  judge.that(
    judge.receipt(atB, t) === undefined && judge.peerRow(atB, t) === undefined,
    "B: the held decision wrote nothing (no receipt, no row)",
  )
  const row = judge.out(judge.rows("a"), t)
  judge.that(
    row?.delivery === "owed" || row?.delivery === "uncertain",
    "A: its task not taken there (owed, or uncertain if the answer was lost)",
  )
})

/** K-FI-NH11 (i)'s control: the decision released before the loss stands. */
export const nh11iKept = verdict("K-FI-NH11 (i) control", (judge) => {
  const t = judge.id("t")
  const atB = judge.rows("b")
  judge.that(
    judge.receipt(atB, t)?.decision === "accepted" && judge.peerRow(atB, t) !== undefined,
    "B: the decision committed before the loss stands",
  )
  judge.that(judge.out(judge.rows("a"), t)?.delivery === "accepted", "A: its task accepted")
})

const guarded = (judge: Judge) => {
  const s = judge.id("s")
  reservedStart(judge, judge.rows("b.before"), s, "B, before")
  judge.that(judge.fact("retirement.result") === "retired", "the helper retired A while B was down")
  judge.that(
    Number(judge.fact("guard.held.at")) < Number(judge.fact("guard.released.at")),
    "the guard's receipts: held, then released",
  )
  judge.that(judge.fact("s.held.exists") === false, "while the guard was held: no session for the start")
  return s
}

/** K-FI-H2b, the open side: the start waits while the guard is held; after its release the end settles it. */
export const h2bOpen = verdict("K-FI-H2b open", (judge) => {
  const s = guarded(judge)
  const atB = judge.rows("b")
  tombstoned(judge, atB, s, "B, after the release")
  sweptWith(judge, atB, String(judge.fact("a.service")), "B")
})

/** K-FI-H2b, the closed side (seeded): the closed start's input settles natively; no create, no prompt. */
export const h2bClosed = verdict("K-FI-H2b closed", (judge) => {
  const s = guarded(judge)
  const row = judge.peerRow(judge.rows("b"), s)
  judge.that(
    row?.state === "stopped" && row.admitted === "withdrawn" && row.created_at === null,
    "B: the closed start's input settled natively (withdrawn); no session, no prompt",
  )
})

const nativeOf = (rows: KRows, from: number, to: number) =>
  rows.localRows
    .filter((row) => row.time_created >= from && row.time_created <= to)
    .sort((x, y) => x.time_created - y.time_created)
    .map((row) => [row.kind, row.notice, row.state, row.reason, row.admitted, row.created, row.followups])
const within = (time: number, from: number, to: number) => time >= from && time <= to

/** The refusal of a new send while N's guard stays held past an agent send's brief wait (`peer/tool.ts` reach). */
const STORE_BUSY = InterlinkText.peer.reach("busy")

/** A recorded call made by the native call A's outbox row records (its session, message and tool call). */
const madeBy = (row: Outbox, call: ToolCall) =>
  row.local_session === call.session && row.local_message === call.message && row.local_call === call.call

/**
 * H2c's peer side in one phase: A's task taken once at B and returned once, and one later message from A accepted at
 * B, each under its sender's item ID and each landing in its intended session (native's own record of the input),
 * with both homes' links on before and after. Across the whole phase, the K rows on both homes are exactly these.
 */
const peerSide = (judge: Judge, phase: "free" | "held") => {
  const held = phase === "held"
  for (const [home, name] of [
    ["A", "a"],
    ["B", "b"],
  ] as const) {
    judge.that(links(judge.status(`${phase}.${name}.linked`))?.type === "on", `${phase}: ${home}'s links on first`)
    judge.that(links(judge.status(`${phase}.${name}.after`))?.type === "on", `${phase}: ${home}'s links still on`)
  }
  const [begin, done] = [Number(judge.fact(`${phase}.begin`)), Number(judge.fact(`${phase}.done`))]
  const inPhase = (row: { readonly time_created: number }) => within(row.time_created, begin, done)
  const [atA, atB] = [judge.rows("a"), judge.rows("b")]
  const [caller, holder] = [judge.session(`a.${phase}.c`), judge.session(`b.${phase}.h`)]
  const id = judge.id(`${phase}.peer`)
  const task = judge.out(atA, id)
  const attempts = held ? 2 : 1
  judge.that(
    task?.kind === "task" &&
      task.delivery === "accepted" &&
      task.task_state === "returned" &&
      task.in_flight === null &&
      task.attempts === attempts &&
      atA.outbox.filter((row) => row.kind === "task" && inPhase(row)).length === 1,
    `${phase}: A's one peer task accepted on attempt ${attempts}, and returned`,
  )
  const sent = judge.tool(`${phase}.peer`)
  judge.that(
    sent.state === "completed" && sent.session === caller && madeBy(task!, sent),
    `${phase}: A's task row is the call a.${phase}.c made`,
  )
  const taken = judge.receipt(atB, id)
  const tasksAtB = atB.peerRows.filter((row) => row.kind === "task" && row.sender_session === null && inPhase(row))
  judge.that(
    taken?.decision === "accepted" && taken.row_id === id && tasksAtB.length === 1 && tasksAtB[0]!.id === id,
    `${phase}: B took A's task once: one acceptance and one row, both under A's item ID`,
  )
  judge.that(atB.native[id]?.session === holder, `${phase}: the task landed in B's b.${phase}.h (native's input)`)
  const returns = atB.outbox.filter((row) => row.kind === "return" && row.task === id)
  const back = returns[0]
  const backAtA = atA.peerRows.filter((row) => row.kind === "return" && row.task === id)
  judge.that(
    returns.length === 1 &&
      back!.delivery === "accepted" &&
      judge.receipt(atA, back!.id)?.row_id === back!.id &&
      backAtA.length === 1 &&
      backAtA[0]!.id === back!.id,
    `${phase}: B returned it once, and A took the return once under B's item ID`,
  )
  judge.that(
    atA.native[back!.id]?.session === caller,
    `${phase}: the return landed in A's a.${phase}.c, the task's own session (native's input)`,
  )
  const messages = atA.outbox.filter((row) => row.kind === "message" && inPhase(row))
  const message = messages[0]
  const resend = judge.tool(held ? "held.late.again" : "free.late")
  judge.that(
    messages.length === 1 &&
      message!.delivery === "accepted" &&
      resend.state === "completed" &&
      resend.session === judge.session(`a.${phase}.d`) &&
      madeBy(message!, resend),
    `${phase}: A holds one later message, the call a.${phase}.d made${held ? " after the release" : ""}, accepted`,
  )
  const lateAtB = atB.peerRows.filter((row) => row.kind === "message" && row.sender_session === null && inPhase(row))
  judge.that(
    judge.receipt(atB, message!.id)?.decision === "accepted" &&
      judge.receipt(atB, message!.id)?.row_id === message!.id &&
      lateAtB.length === 1 &&
      lateAtB[0]!.id === message!.id &&
      atB.native[message!.id]?.session === holder,
    `${phase}: B took the later message once, under A's item ID, and it landed in b.${phase}.h (native's input)`,
  )
  const cue = `Fixture H2c ${phase} late note`
  const notes = Object.entries(atB.native).filter(([, input]) => input.text.includes(cue))
  judge.that(
    notes.length === 1 && notes[0]![0] === message!.id,
    `${phase}: B's native record holds one input with the later message's text, the one A sent`,
  )
  const only = (rows: readonly { readonly id: string; readonly time_created: number }[], want: readonly string[]) =>
    JSON.stringify(
      rows
        .filter(inPhase)
        .map((row) => row.id)
        .sort(),
    ) === JSON.stringify([...want].sort())
  judge.that(
    only(atA.outbox, [id, message!.id]) &&
      only(atA.receipts, [back!.id]) &&
      only(atB.receipts, [id, message!.id]) &&
      only(atB.outbox, [back!.id]),
    `${phase}: across the whole phase, K's rows on both homes are exactly the task, its return and the one later message`,
  )
  return { task: task!, message: message! }
}

/**
 * K-FI-H2c (the co-owner's C20 (c) condition, with its bounded added row, 2026-11-25). The native part: with N's
 * guard held, B's native exchange (task, return, message) has the same outcome as with it free, within the free one's
 * time. The added row: the guard taken only after both homes read links on, held for a bounded window. A peer task
 * whose first attempt N refused before any byte (its pre-send sample busy) stays owed, and after the release is
 * delivered and returned exactly once, at its due time D (the refusal plus one retry step), within D plus 1.5 s; a
 * retry a contact with B brought forward is reported as that, inconclusive. Each input lands in its intended session
 * by native's own record. A new send inside the window ends in the tool's refusal, with no K row for its call, and
 * goes once when sent again after it. The free phase is the control. The live row covers the retry path; the
 * claim-time reread's backoff has focused coverage only (K-T-RETRYWAKE's three consecutive busy claims, retried at 1,
 * 2 and 5 s).
 */
export const h2c = verdict("K-FI-H2c", (judge) => {
  const [fs, fe, hs, he] = ["free.start", "free.end", "held.start", "held.end"].map((name) => Number(judge.fact(name)))
  const [heldAt, releasedAt] = [Number(judge.fact("guard.held.at")), Number(judge.fact("guard.released.at"))]
  const window = Number(judge.fact("held.window"))
  judge.that(
    Number(judge.fact("held.begin")) <= heldAt && heldAt <= window && window <= hs && he <= releasedAt,
    "the guard taken after both homes read links on and A's first claim committed, and held through the exchange",
  )
  const span = releasedAt - heldAt
  // Its maximum is the release-before-due check below, against A's recorded due time.
  judge.that(
    span >= H2C_WINDOW_MIN_MS,
    `the held window at least ${H2C_WINDOW_MIN_MS} ms (${span} ms), longer than an agent send's wait for the guard`,
  )
  const [free, held] = [fe - fs, he - hs]
  judge.that(
    held <= Math.max(2 * free, free + 2_000),
    `the held exchange within the free one's range (${held} ms against ${free} ms)`,
  )
  for (const name of ["held.task", "held.return", "held.message"])
    judge.that(!/deferred|busy/i.test(judge.status(name)), `${name}: no deferred or busy text`)
  const atB = judge.rows("b")
  const [freeRows, heldRows] = [nativeOf(atB, fs, fe), nativeOf(atB, hs, he)]
  judge.that(
    freeRows.length > 0 && JSON.stringify(freeRows) === JSON.stringify(heldRows),
    "the same native rows in both exchanges (kind, state, admitted)",
  )
  const freeSide = peerSide(judge, "free")
  const heldSide = peerSide(judge, "held")
  // The deferral, judged against the retry's actual due time D (the cross-family review's MUST 1, 2026-11-29): the
  // refused attempt's observation R plus `retrySteps[0]` (`dispatch.ts` `nextAt`; N's `notSent` carries no
  // `retryAfter`), read from the harness's sample of A's row taken inside the window, before the release, and checked
  // against the due time that sample and the stopped row hold. The claim and the acceptance leave that due time as it
  // was (`dispatch.ts:505-517, 584-626`). The window's clock plus the step is only D's floor (R follows the cut's
  // release): reported, never judged. A due time before D was rewritten after the refusal, as N's `reachable` after a
  // fresh hello, or a signed contact change, does to an idle owed attempt (`network/transport.ts:550-575, 943-984`;
  // `worker.ts:320-321`; `reconcile.ts:111-172`); the run then tested that contact, not the retry path, and records no
  // evidence of the contact's cause, so it is inconclusive. Nothing moves the due time later: a later one fails.
  const task = heldSide.task
  const sample = (name: string) => judge.fact(`held.sample.${name}`)
  const call = judge.tool("held.peer")
  judge.that(
    sample("task") === task.id &&
      sample("local_session") === call.session &&
      sample("local_message") === call.message &&
      sample("local_call") === call.call,
    "held: the sample is of A's row for the held task's own call (its item, session, message and call)",
  )
  const [read, refusedAt] = [Number(sample("at")), Number(sample("observation.at"))]
  judge.that(
    window <= refusedAt && refusedAt <= read && read < releasedAt,
    "held: the sample read after the first attempt's refusal and before the release",
  )
  judge.that(
    sample("attempts") === 1 &&
      sample("delivery") === "owed" &&
      sample("in_flight") === null &&
      sample("first_sent_at") === task.first_sent_at &&
      task.first_sent_at !== null &&
      task.first_sent_at <= window &&
      sample("observation.type") === "notSent" &&
      sample("observation.text") === InterlinkNetworkText.transport,
    "held: before the release, one attempt claimed before the window and cleared as notSent with N's transport text, the task owed (inferred, from the guard installed before the cut's release: N's pre-send sample read busy; not observed directly)",
  )
  const step = peerDefaults.retrySteps[0]!
  const due = refusedAt + step
  const floor = window + step
  const [sampled, stored] = [sample("next_attempt_at"), task.next_attempt_at]
  judge.that(
    typeof sampled === "number" && stored !== null && sampled <= due && stored <= due,
    `held: A's retry due no later than the refusal plus ${step} ms (sampled ${sampled}, stopped ${stored}, due ${due})`,
  )
  judge.unless(
    sampled !== due || stored !== due,
    `held: A's retry due time was brought forward after the refusal (due ${due}; sampled ${sampled}, stopped ${stored}), as a contact with B does: this run tested that contact, not the retry path; inconclusive, rerun, and report the contact as itself`,
  )
  judge.that(
    releasedAt < due,
    `held: the guard released ${due - releasedAt} ms before the retry was due, so that retry is attempt 2`,
  )
  const [claimed, accepted] = [task.last_attempt_at, task.decided_at]
  judge.that(
    claimed !== null && accepted !== null && due <= claimed && claimed <= accepted,
    `held: the retry claimed at or after its due time (${(claimed ?? Number.NaN) - due} ms after), then accepted`,
  )
  const received = judge.receipt(atB, task.id)!.time_created
  judge.that(received >= releasedAt - RETRY_SLACK_MS, "held: B received the task only after the release")
  judge.that(
    accepted! <= due + RETRY_SLACK_MS,
    `held: delivered at the first retry due after the release, ${accepted! - due} ms after its due time (within +${RETRY_SLACK_MS} ms); that due time ${due - floor} ms after the window's floor; accepted ${accepted! - releasedAt} ms after the release, on attempt ${task.attempts}`,
  )
  // The refused send (MUST 2): the tool's terminal refusal, exactly the store-busy text, no success recorded for it,
  // and no A outbox row for that native call; the whole-phase check above holds K's rows to the resend's alone.
  const refused = judge.tool("held.late")
  judge.that(
    refused.state === "error" &&
      judge.status("held.late") === STORE_BUSY &&
      judge.calls()["held.late"] === undefined &&
      refused.session === judge.session("a.held.d"),
    "held: the later message a.held.d sent inside the window ended in the tool's refusal, exactly the store-busy text",
  )
  judge.that(
    !judge.rows("a").outbox.some((row) => row.local_call === refused.call || row.local_message === refused.message),
    "held: A holds no outbox row for that refused call (no K row for it on either home: inferred, not proof that nothing was written)",
  )
  judge.that(heldSide.message.time_created >= releasedAt, "held: the later message sent once, after the release")
  judge.that(
    freeSide.task.first_sent_at !== null && judge.status("free.late") !== STORE_BUSY,
    "free: the task accepted at its first attempt, and the later message at once",
  )
})

/**
 * Stops when empty, proved by time: after A's last open relationship closed (T's `time_closed` at A, A's own clock for
 * an end, B's decision for a return), at most one `k.worker.after-scan`, the final scan, by the close plus one check
 * period and the margin; after that bound, no scan and no validity read for the rest of the window. A worker that
 * re-arms its check scans again by the close plus two periods. Hit times are the child's `at`, taken at the cut; a hit
 * belongs to the window by the child's `cutSequence` between its mark and end beacons, never by comparing clocks.
 */
const quietAfter = (
  judge: Judge,
  mark: string,
  noRead: boolean,
  side = "A",
  close: () => number | null = () => judge.out(judge.rows("a"), judge.id("t"))?.time_closed ?? null,
  what = "T's close time",
) => {
  steady(judge, mark)
  const closed = close()
  judge.that(closed !== null, `${side}: ${what} recorded`)
  const bound = closed! + H2D_CHECK_MS + H2D_FINAL_SCAN_MARGIN_MS
  const last = (name: string) => {
    const hits = judge.fact(name)
    judge.that(typeof hits === "number", `"${name}" counted`)
    return hits === 0 ? undefined : judge.fact(`${name}.last`)
  }
  const wakes = judge.fact(`${mark}.wakes`)
  const wake = last(`${mark}.wakes`)
  judge.that(typeof wakes === "number" && wakes <= 1, `${side}: at most one worker scan after the close, the final one`)
  judge.that(
    wake === undefined || (typeof wake === "number" && wake >= closed! && wake <= bound),
    `${side}: the final scan by the close plus one check period; no scan after that bound`,
  )
  const read = last(`${mark}.reads`)
  judge.that(
    read === undefined || (typeof read === "number" && read <= bound),
    `${side}: no validity read after that bound`,
  )
  if (noRead) judge.that(judge.fact(`${mark}.reads`) === 0, `${side}: no validity read in that window`)
}
/**
 * A window whose times the verdict reads must not hold a wall-clock step. The worker sleeps relative times against
 * wall deadlines, so a wall step inside the window, in either process, moves its scans or the window's ends without
 * any change in K: such a run is inconclusive, and is rerun. Each process is held to its own pair, the controller's at
 * the mark and the window's end and the child's at its beacons: a monotonic clock is process-relative (Bun's
 * `process.hrtime` on Windows), so `mono` is never compared across processes.
 */
const steady = (judge: Judge, mark: string) => {
  const pairs = [
    ["the controller", `${mark}.at`, `${mark}.mono`, `${mark}.end`, `${mark}.end.mono`],
    ["the child", `${mark}.child.at`, `${mark}.child.mono`, `${mark}.child.end`, `${mark}.child.end.mono`],
  ] as const
  for (const [who, ...names] of pairs) {
    const [wallFrom, monoFrom, wallTo, monoTo] = names.map((name) => judge.fact(name))
    judge.that(
      [wallFrom, monoFrom, wallTo, monoTo].every((value) => typeof value === "number"),
      `${who}'s wall and monotonic clocks recorded at the mark and at the window's end`,
    )
    const wall = (wallTo as number) - (wallFrom as number)
    const mono = (monoTo as number) - (monoFrom as number)
    judge.unless(
      Math.abs(wall - mono) > H2D_CLOCK_STEP_TOLERANCE_MS,
      `wall clock stepped in the window, in ${who} (wall ${wall} ms, monotonic ${mono} ms): inconclusive, rerun`,
    )
  }
}
/**
 * A home's own links line at the window's end (`<mark>.own`). N's fatal listener path emits `dispatch-off` with no
 * cut (`network/transport.ts:404-409`); K takes the links off and wakes its worker (`peer/scope.ts:241-248`), and the
 * line is where that shows. Linked runs must still read on; a links-off run must still read off, for its own cause.
 */
const linksAtEnd = (judge: Judge, mark: string, off?: string, side = "A") => {
  const end = links(judge.status(`${mark}.own`))
  if (off === undefined) {
    judge.that(
      end?.type === "on",
      `${side}'s links stayed on through the window (a links-off line here means ${side}'s links went off during the window)`,
    )
    return
  }
  const start = links(judge.status(off))
  judge.that(
    end?.type === "links-off" && start?.type === "links-off" && end.cause === start.cause,
    `${side}'s links still off at the window's end, for the same cause`,
  )
}
/** H2d at A: T closed by A's own reading of the store, the scope ended and swept, and nothing else to B. */
const closedByCheck = (judge: Judge) => {
  const b = String(judge.fact("b.service"))
  const t = judge.id("t")
  const atA = judge.rows("a")
  const task = judge.out(atA, t)
  judge.that(
    task?.task_state === "closed" && task.task_local === "relationship-ended",
    "A: T closed, relationship ended, by A's own reading of the store",
  )
  sweptWith(judge, atA, b, "A", "other")
  judge.that(
    atA.outbox.every((row) => row.peer_service !== b || row.id === t),
    "A: no other item for B and no call toward it (no hint produced, by construction)",
  )
  quietAfter(judge, "after", false)
}
/** H2d at B: its K-aware boot cancels T, records exactly one close report `ended`, never sent. */
const holderSide = (judge: Judge) => {
  const t = judge.id("t")
  const atB = judge.rows("b")
  cancelledByEnd(judge, atB, t, "B")
  const reports = reportsFor(atB, t)
  judge.that(
    reports.length === 1 && reports[0]!.delivery === "ended" && reports[0]!.attempts === 0,
    "B: exactly one close report, ended, never sent",
  )
}

/** K-FI-H2d, A's links off: the check ends the scope with no hint. */
export const h2dOff = verdict("K-FI-H2d off", (judge) => {
  judge.that(links(judge.status("off.own"))?.type === "links-off", "A's links line reads off")
  closedByCheck(judge)
  linksAtEnd(judge, "after", "off.own")
  holderSide(judge)
})

/** K-FI-H2d, A linked: the same, with no exchange with B. */
export const h2dLinked = verdict("K-FI-H2d linked", (judge) => {
  judge.that(links(judge.status("linked.own"))?.type === "on", "A's links line reads on")
  closedByCheck(judge)
  linksAtEnd(judge, "after")
  holderSide(judge)
})

/** K-FI-H2d's confusable side and idle-valid control: nothing ended closes nothing; idle, no wake and no read. */
export const h2dKept = verdict("K-FI-H2d control", (judge) => {
  const b = String(judge.fact("b.service"))
  const atA = judge.rows("a")
  judge.that(scopesWith(atA, b)[0]?.state === "valid", "A: its scope with B still valid")
  const task = judge.out(atA, judge.id("t"))
  judge.that(task?.task_state === "returned" && task.return_id !== null, "A: T returned by B, not closed")
  quietAfter(judge, "idle", true)
  // A stays linked throughout the control: B only restarted, then returned T.
  linksAtEnd(judge, "idle")
})

/** K-FI-H2d, the held side (N4a): the check reads the held scope, finds the end and closes T. */
export const h2dHeld = verdict("K-FI-H2d held", (judge) => {
  const listed = scopes(judge.status("a.held"))
  judge.that(listed.length > 0 && listed.every((line) => line.state === "held"), "A's scope with B read held")
  closedByCheck(judge)
  linksAtEnd(judge, "after")
})

/**
 * K-H-WAITING's restored side: after the clean record, the restore read by B's check keeps its re-trigger's key, so the
 * next scan, at once, re-drives and admits the waiting message (`3a2d62d943`). This bounds the admission after the
 * restore; without the kept key it comes at the next check, a period later (5 s here). It allows for the rest of the
 * restore's own pass, whose reconcile page toward the stopped A is refused at connect.
 */
export const RESTORE_CYCLE_MS = 2_000
/** A step's own receipt time (the controller's) may follow the record's publication, which the home can read first. */
export const WAITING_SLACK_MS = 1_500
const admittedNow = (row: PeerRow | undefined) => row?.admitted === "admitted" || row?.admitted === "read"

/**
 * K-H-WAITING (the co-owner's held message-only finding, live): a message waiting at B, which opens no relationship,
 * keeps B's open-relationship check armed: B rereads its scope with A every period while the message waits, reads A's
 * retirement within one period, withdraws the message as ended, ends and sweeps the scope, then goes quiet.
 */
export const waitingEnded = verdict("K-H-WAITING", (judge) => {
  const a = String(judge.fact("a.service"))
  const m = judge.id("m")
  const reads = judge.fact("armed.reads")
  judge.that(
    typeof reads === "number" && reads >= 2,
    "B: while only the message waited, its check reread the scope with A each period (two reads in two periods)",
  )
  judge.that(judge.fact("retirement.result") === "retired", "the helper retired A while B ran")
  const atB = judge.rows("b")
  judge.that(judge.receipt(atB, m)?.decision === "accepted", "B: the message's receipt accepted")
  withdrawnByEnd(judge, atB, m, "B")
  sweptWith(judge, atB, a, "B", "other")
  const ended = scopesWith(atB, a)[0]?.since ?? null
  const [from, to] = [judge.fact("retiring"), judge.fact("retired")]
  judge.that(
    typeof from === "number" &&
      typeof to === "number" &&
      ended !== null &&
      ended >= from &&
      ended <= to + H2D_CHECK_MS + H2D_FINAL_SCAN_MARGIN_MS,
    "B: its scope ended within one check period of A's retirement",
  )
  quietAfter(judge, "after", false, "B", () => ended, "its scope's end time")
  linksAtEnd(judge, "after", undefined, "B")
})

/** K-H-WAITING's control: the message admitted at once, so nothing at B waits or is open: no check, no read. */
export const waitingKept = verdict("K-H-WAITING control", (judge) => {
  const a = String(judge.fact("a.service"))
  const atB = judge.rows("b")
  judge.that(admittedNow(judge.peerRow(atB, judge.id("m"))), "B: the message admitted at once")
  judge.that(judge.fact("retirement.result") === "retired", "the helper retired A while B ran")
  judge.that(
    scopesWith(atB, a)[0]?.state === "valid",
    "B: its scope with A still valid: nothing open and nothing waiting, so B read nothing",
  )
  const retired = judge.fact("retired")
  quietAfter(judge, "idle", true, "B", () => (typeof retired === "number" ? retired : null), "A's retirement time")
  linksAtEnd(judge, "idle", undefined, "B")
})

/**
 * K-H-WAITING's restored side (N4a, A the publisher): B's check, armed by the waiting message alone, reads the hold
 * and then the clean record; the restore re-drives the message in its own scan.
 */
export const waitingRestored = verdict("K-H-WAITING restored", (judge) => {
  const a = String(judge.fact("a.service"))
  const m = judge.id("m")
  for (const name of ["b.held", "b.held.again"]) {
    const listed = scopes(judge.status(name))
    judge.that(listed.length > 0 && listed.every((line) => line.state === "held"), `${name}: B's scope with A held`)
  }
  steady(judge, "resolved")
  const atB = judge.rows("b")
  const scope = scopesWith(atB, a)[0]
  judge.that(scope?.state === "valid", "B: its scope with A valid again, restored")
  const restored = scope?.since ?? null
  const published = judge.fact("valid.at")
  judge.that(
    restored !== null &&
      typeof published === "number" &&
      restored >= published - WAITING_SLACK_MS &&
      restored <= published + H2D_CHECK_MS + H2D_FINAL_SCAN_MARGIN_MS,
    "B: the restore read within one check period of the clean record",
  )
  const admitted = judge.fact("admits.last")
  judge.that(judge.fact("admits") === 1, "B: one admission after the clean record, the waiting message's")
  judge.that(
    restored !== null &&
      typeof admitted === "number" &&
      admitted >= restored &&
      admitted - restored <= RESTORE_CYCLE_MS,
    `B: the waiting message admitted in the restore's own scan, within ${RESTORE_CYCLE_MS} ms`,
  )
  judge.that(admittedNow(judge.peerRow(atB, m)), "B: the message admitted")
  judge.that(judge.receipt(atB, m)?.decision === "accepted", "B: the message's receipt accepted")
})

/**
 * K §16 step 3's one rollback predicate, from a `session_status peers` reading on the retired home after its K-aware
 * restart: the home reads retired and its local completion reads done. Anything else, a missing reading included,
 * stops the downgrade.
 */
export const downgradeAllowed = (text: string | undefined) =>
  text !== undefined && links(text)?.type === "retired" && completion(text) === "done"

/**
 * K-FI-R1H2, the crash side: refused downgrade; the K-aware boot settles the start; pre-K then creates nothing. While
 * the sweep is held after its fence, the boot is in its prepass, below `classified` (`il/peer/boot.ts:56-61,103-110`),
 * so the links line reads `starting`; `retired` cannot be reached there. The retired fact shows in the completion line,
 * which only a retired fact renders (`peer/status.ts:326-345`), reading not done.
 */
export const r1h2 = verdict("K-FI-R1H2", (judge) => {
  const s = judge.id("s")
  reservedStart(judge, judge.rows("b.before"), s, "B, before")
  const held = judge.status("b.proof.held")
  judge.that(
    links(held)?.type === "starting" && completion(held) === "not-done" && !downgradeAllowed(held),
    "the downgrade check refused while B's sweep was held after its fence (links starting, the retired fact's completion not done)",
  )
  judge.that(downgradeAllowed(judge.status("b.done")), "after B's K-aware boot's sweep the downgrade check allows it")
  tombstoned(judge, judge.rows("b.k"), s, "B, K-aware")
  const prek = judge.peerRow(judge.rows("b.prek"), s)
  judge.that(
    prek?.created_at === null && prek.admitted === "withdrawn",
    "B, pre-K: no session created for the start, nothing re-admitted",
  )
})

/** K-FI-R1H2's hazard: the pre-K build on the unswept crash state creates the start's session (the cut is real). */
export const r1h2Hazard = verdict("K-FI-R1H2 hazard", (judge) => {
  const s = judge.id("s")
  reservedStart(judge, judge.rows("b.before"), s, "B, before")
  const created = judge.peerRow(judge.rows("b.prek"), s)?.created_at
  judge.that(
    typeof created === "number",
    "the pre-K build created the start's session on the unswept state (the stopped row, its creation time a number)",
  )
})

/** K-FI-R1H2, the done side: no crash; B's completion reads done at once, with A stopped. */
export const r1h2Done = verdict("K-FI-R1H2 done", (judge) => {
  const atB = judge.rows("b")
  judge.that(completion(judge.status("b.done")) === "done", "B's completion line reads done")
  cancelledByEnd(judge, atB, judge.id("s"), "B")
  sweptWith(judge, atB, String(judge.fact("a.service")), "B")
})

/** Native holds no entry under the input's ID, in the inbox or the transcript. */
const absent = (rows: KRows, id: string) => {
  const input = rows.peerInputs.find((entry) => entry.id === id)
  return input !== undefined && !input.inbox && !input.transcript
}

/** K-FI-NH4 (p): an admitted message reverted unread, then the end: withdrawn by the sweep; pre-K re-admits nothing. */
export const nh4p = verdict("K-FI-NH4 (p)", (judge) => {
  const m = judge.id("m")
  const before = judge.rows("b.before")
  judge.that(judge.peerRow(before, m)?.admitted === "admitted", "B, before: the message admitted, never read")
  judge.that(absent(before, m), "B, before: the revert left the admitted message absent from inbox and transcript")
  judge.that(completion(judge.status("b.done")) === "done", "B's completion line reads done")
  withdrawnByEnd(judge, judge.rows("b.k"), m, "B, K-aware")
  withdrawnByEnd(judge, judge.rows("b.prek"), m, "B, after the pre-K boot")
  judge.that(absent(judge.rows("b.prek"), m), "B, after the pre-K boot: nothing re-admitted")
})

/** Whether native's own copy of the input under `id`, in the inbox or once promoted in history, contains `part`. */
const says = (rows: KRows, id: string, part: string) => (rows.native[id]?.text ?? "").includes(part)
const CUT = "\u0000"
/** K-CTL-6's notice texts at A, and K-FI-NH12 (f)'s at B, from K's producers (`InterlinkText.peer`). */
const CTL6 = {
  /** B's report, in A's words: "Task T was stopped on <server>". */
  closedOn: (t: string) => InterlinkText.peer.closed(t, CUT, "stopped").split(CUT)[0]!,
  /** A reconcile round's finding: "Task T was stopped there". */
  closedThere: (t: string) => InterlinkText.peer.reconcile.closed(t, "stopped", undefined).replace(/\.$/, ""),
  reconciled: InterlinkText.peer.reconciled(CUT, 0, []).split(CUT)[0]!,
  earlier: InterlinkText.peer.history.earlier,
}

/**
 * K-CTL-6 (a labelled unsafe bypass): a Stop on the pre-K build; the re-upgraded K's backstop writes the one report.
 * At A either designed order closes T's view, and the checks name which: B's report first (it wakes the caller), or a
 * reconcile round on B's new contact first, the report then passive.
 */
export const ctl6 = verdict("K-CTL-6", (judge) => {
  const t = judge.id("t")
  const prek = judge.rows("b.prek")
  judge.that(judge.peerRow(prek, t)?.state === "stopped", "B, pre-K: the user's Stop closed T natively")
  judge.that(reportsFor(prek, t).length === 0, "B, pre-K: no report written")
  const reports = reportsFor(judge.rows("b"), t)
  judge.that(
    reports.length === 1 && reports[0]!.delivery === "accepted" && reports[0]!.attempts === 1,
    "B, re-upgraded: the backstop wrote the one missing report, sent once",
  )
  const atA = judge.rows("a")
  judge.that(judge.out(atA, t)?.task_state === "stopped", "A: T reads stopped")
  // A holds B's report under the report's own ID (`peer/receive.ts:1374-1405`). Two orders are designed (K 4.4, 5.3):
  // B's fresh hello can raise `address-changed` at A before the report lands, and a reconcile round then closes T's
  // view first; the report that follows is passive, about an earlier state (`peer/merge.ts:295-300`). Every text and
  // marker is native's, by the row's ID: A's caller ran a turn, and promotion clears a row's `payload`. The merge's
  // waking admission carries no history label and its passive one always does (`peer/receive.ts:1362-1373`); a
  // reconcile notice that woke carries no stored-notice marker (`peer/reconcile.ts:313-324`, `il/rows.ts:609`).
  const report = judge.peerRow(atA, reports[0]!.id)
  judge.that(
    report?.kind === "notice" &&
      report.notice === "stopped" &&
      report.task === t &&
      says(atA, report.id, CTL6.closedOn(t)),
    "A: B's report recorded under its own ID, and native holds its text: T was stopped there",
  )
  const rounds = atA.localRows.filter((row) => row.kind === "notice" && row.notice === "delivery" && row.task === t)
  if (rounds.length === 0)
    judge.that(
      !says(atA, report!.id, CTL6.earlier),
      "A, report first: B's report closed T's view and woke the caller (no history label); no reconcile round closed it",
    )
  else
    judge.that(
      rounds.length === 1 &&
        says(atA, rounds[0]!.id, CTL6.reconciled) &&
        says(atA, rounds[0]!.id, CTL6.closedThere(t)) &&
        atA.native[rounds[0]!.id]?.stored === false &&
        rounds[0]!.time_created <= report!.time_created &&
        says(atA, report!.id, CTL6.earlier),
      "A, reconcile first: one round on B's new contact closed T's view and woke the caller; B's report then arrived passive, about an earlier state",
    )
})

/**
 * K-FI-NH10's remaining checks: a copy's inherited uncertain and reserved items expire as "may have reached", never
 * "not delivered": their views stay open (an unexposed expiry closes its view "not delivered"). After its fresh
 * enrolment, one notice per session holding inherited work. B, stopped at the end, never received the task.
 */
export const nh10Exposed = verdict("K-FI-NH10 exposed", (judge) => {
  judge.that(links(judge.status("copy.off.own"))?.type === "links-off", "the copy's links line reads off")
  const off = judge.rows("copy.off")
  const start = judge.out(off, judge.id("r"))
  judge.that(
    start?.kind === "start" &&
      start.delivery === "expired" &&
      start.admission === "reserved" &&
      start.task_state === "open",
    "the copy: the reserved start expired, exposed",
  )
  const tasks = off.outbox.filter((row) => row.kind === "task")
  judge.that(
    tasks.length === 1 && tasks[0]!.delivery === "expired" && tasks[0]!.task_state === "open",
    "the copy: the task found in flight expired, exposed",
  )
  const atB = judge.rows("b")
  const u = tasks[0]?.id
  judge.that(
    u !== undefined && judge.peerRow(atB, u) === undefined && judge.receipt(atB, u) === undefined,
    "B: the task never arrived (no row, no receipt)",
  )
  judge.that(judge.fact("unknown") === 1 && judge.fact("reserved") === 1, "one 'may have reached' notice for each")
  judge.that(judge.fact("not") === 0, 'never "not delivered"')
  judge.that(judge.fact("copied") === 1, "after the enrolment: one notice for the session holding inherited work")
  const atCopy = judge.rows("copy")
  judge.that(
    atCopy.scopes.length > 0 && atCopy.scopes.every((scope) => endedAndSwept(scope) && scope.end_cause === "copy"),
    "the enrolled copy: every inherited scope ended (copy) and swept",
  )
  judge.that(
    atCopy.outbox.every((row) => row.attempts === off.outbox.find((was) => was.id === row.id)?.attempts),
    "the enrolled copy: nothing sent",
  )
})

/** Co-owner check 1: N's old-profile reader lets K end the scope positively; the start never prepared. */
export const check1 = verdict("K-H-CHECK-1", (judge) => {
  judge.that(links(judge.status("b.on"))?.type === "on", "B's own fact active: its links line reads on")
  const atB = judge.rows("b")
  sweptWith(judge, atB, String(judge.fact("a.service")), "B")
  tombstoned(judge, atB, judge.id("s"), "B")
})

/** Co-owner check 1's control: without the reader N's fact is unavailable; nothing ends and the start waits. */
export const check1Kept = verdict("K-H-CHECK-1 control", (judge) => {
  const s = judge.id("s")
  const atB = judge.rows("b")
  judge.that(links(judge.status("b.off"))?.type === "links-off", "B's links line reads off")
  judge.that(scopesWith(atB, String(judge.fact("a.service")))[0]?.state !== "ended", "B: its scope not ended")
  reservedStart(judge, atB, s, "B")
})

/** Co-owner check 2: no K storage while N's home lease is held; after its release K stores and links. */
export const check2 = verdict("K-H-CHECK-2", (judge) => {
  judge.that(judge.fact("held.storage") === 0, "while the lease was held: K's branch did not store")
  judge.that(judge.fact("after.storage") === 1, "after the release: K's branch stored once")
  judge.that(links(judge.status("linked.own"))?.type === "on", "A linked")
  const present = judge.rows("a").present
  judge.that(present.scope && present.receipts && present.outbox && present.peerColumns, "A: K's storage complete")
})

/** K's verdicts, by K's case name. */
export const verdicts = {
  "K-H-SMOKE": smoke,
  "K-T-COLLECTOR": collector,
  "K-FI-NH1 (d) held": nh1Held,
  "K-FI-NH1 (d) recovered": nh1Recovered,
  "K-FI-NH1 (d) failed": nh1Failed,
  "K-FI-NH12 (c)": nh12Ended,
  "K-FI-NH12 (c) control": nh12Kept,
  "K-FI-NH12 (f)": nh12Deferred,
  "K-FI-NH7 / BARRIER / H2a: commit": barrierCommit,
  "K-FI-NH7 / BARRIER / H2a: interrupt": barrierInterrupt,
  "K-FI-S83": leaveOffline,
  "K-FI-END-COPY-OWNER": copyOwner,
  "K-FI-NH10": copyHeld,
  "K-H-RETRY": retryPending,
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
  "K-H-CHECK-1": check1,
  "K-H-CHECK-1 control": check1Kept,
  "K-H-CHECK-2": check2,
} as const

export type CaseName = keyof typeof verdicts
