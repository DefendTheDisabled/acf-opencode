// ACF: CP-ocp-113 slice 8 (CP-ocp-115's H cases). K's verdicts: what each of K's H cases must observe, judged from
// what the harness records (`Observation`), and the predicates the harness polls while a home runs (`meets`). K owns
// these semantics; CP-ocp-115 owns the processes, roots, turns and reports (CP-ocp-115 §3, rows 175 and 200). Every
// text shape below is built from K's own producers (`InterlinkText`), so a wording change moves the verdict with it.
// Tranche 1: K-H-SMOKE's K part, K-T-COLLECTOR, K-FI-NH1 (d), NH12 (c) and (f), NH7 with BARRIER and H2a, S83,
// END-COPY-OWNER and NH10. Synthetic IDs only.
import { InterlinkPeerScope } from "@opencode/core/acf/interlink/peer/scope"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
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
}

export interface Verdict {
  readonly case: string
  readonly pass: boolean
  /** The conditions checked, in order; on a failure the last is the one not met. */
  readonly checks: readonly string[]
  readonly reason?: string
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
  | { readonly scopes: "ended"; readonly cause?: "peer" | "copy" | "other" }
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
      (line) => line.state === "ended" && line.swept && (until.cause === undefined || line.cause === until.cause),
    )
  )
}

// --- Judging --------------------------------------------------------------------------------------------------------

class Unmet extends Error {}

interface Judge {
  /** One condition, recorded; the verdict fails here when it does not hold. */
  that(condition: boolean, what: string): void
  status(name: string): string
  rows(name: string): KRows
  metadata(name: string): Readonly<Record<string, unknown>>
  /** Every recorded call's metadata, by name. */
  calls(): Observation["metadata"]
  fact(name: string): string | number | boolean | null
  /** A recorded call's item ID (`metadata[name].id`). */
  id(name: string): string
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
      out: (rows, id) => touch(rows.outbox.find((row) => row.id === id)),
      peerRow: (rows, id) => touch(rows.peerRows.find((row) => row.id === id)),
      receipt: (rows, id) => touch(rows.receipts.find((row) => row.id === id)),
    }
    const seeded = () => observation.seeded.filter((id) => read.has(id))
    try {
      body(judge)
      return { case: name, pass: true, checks, seeded: seeded() }
    } catch (error) {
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
 * its Stop's report are written `owed` and not claimed. At A's next linked boot each is sent once and taken.
 */
export const nh12Deferred = verdict("K-FI-NH12 (f)", (judge) => {
  judge.that(links(judge.status("off.own"))?.type === "links-off", "A's links line reads off")
  const [returned, stopped, late] = [judge.id("t1"), judge.id("t2"), judge.id("t3")]
  const report = (rows: KRows, task: string, kind: "return" | "notice") =>
    rows.outbox.find(
      (row) => row.task === task && row.kind === kind && (kind === "return" || row.notice_key === "close"),
    )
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
  for (const [task, kind] of [
    [returned, "return"],
    [stopped, "notice"],
  ] as const) {
    const row = report(after, task, kind)
    judge.that(row?.delivery === "accepted" && row.attempts === 1, `after relinking: A's ${kind} for ${task} sent once`)
  }
  const atB = judge.rows("b")
  judge.that(judge.out(atB, returned)?.task_state === "returned", "B: the first task reads returned")
  judge.that(judge.out(atB, stopped)?.task_state === "stopped", "B: the second task reads stopped")
  judge.that(judge.out(atB, late)?.delivery === "accepted", "B: its task sent while A was off was then taken")
})

/**
 * K-FI-NH7 with BARRIER and H2a, the commit side: a decision held at `k.tx.before-commit` while the helper retires
 * the peer. The publication waits for the commit (or the helper answers busy and retries after it); the decision is
 * ordered before the end; the end's sweep then cancels the task.
 */
export const barrierCommit = verdict("K-FI-NH7 / BARRIER / H2a: commit", (judge) => {
  const b = String(judge.fact("b.service"))
  const result = judge.fact("helper.result")
  judge.that(
    (result === "retired" && judge.fact("helper.before-release") === false) ||
      (result === "busy" && judge.fact("helper.retried.result") === "retired"),
    "the helper published only after A's commit",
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

/** The same, the interrupt side: the decision interrupted inside the span rolls back, and the guard is released. */
export const barrierInterrupt = verdict("K-FI-NH7 / BARRIER / H2a: interrupt", (judge) => {
  const b = String(judge.fact("b.service"))
  judge.that(judge.fact("helper.result") === "retired", "the helper published: the guard was released")
  const atA = judge.rows("a")
  const id = judge.id("t")
  judge.that(judge.receipt(atA, id) === undefined, "A: no receipt for the interrupted decision")
  judge.that(judge.peerRow(atA, id) === undefined, "A: no row for it")
  const scope = scopesWith(atA, b)
  judge.that(scope.length === 1 && endedAndSwept(scope[0]!), "A: its scope with B ended and swept")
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
 * K-FI-NH10: a full copy of A runs `links-off`: nothing ended and its owed item expires unsent ("not delivered"). After
 * its fresh enrolment every inherited scope ends `copy` and nothing is sent; the original A keeps its relationship.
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
  judge.that(
    item?.delivery === "expired" && item.attempts === 0 && item.first_sent_at === null,
    'the copy, off: the owed item expired, never sent ("not delivered")',
  )
  judge.that(judge.peerRow(off, held)?.state === "open", "the copy, off: the inbound task untouched")
  judge.that(judge.fact("copy.service") !== judge.fact("a.service"), "the enrolled copy has its own ServiceID")
  const atCopy = judge.rows("copy")
  judge.that(
    atCopy.scopes.length > 0 && atCopy.scopes.every((scope) => endedAndSwept(scope) && scope.end_cause === "copy"),
    "the enrolled copy: every inherited scope ended (copy) and swept",
  )
  judge.that(
    atCopy.outbox.every((row) => row.attempts === 0),
    "the enrolled copy: nothing sent",
  )
  const atA = judge.rows("a")
  judge.that(scopesWith(atA, b)[0]?.state === "valid", "the original A: its relationship still valid")
  judge.that(judge.peerRow(atA, held)?.state === "open", "the original A: the inbound task still open")
})

/** Tranche 1's verdicts, by K's case name. */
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
} as const

export type CaseName = keyof typeof verdicts
