// ACF: CP-ocp-113 slice 8 (CP-ocp-115's H cases): K's verdicts and predicates at D level, each with a positive and a
// confusable negative over K's real outputs. Texts are K's producers' and the real `peers` view's. Rows come from K's
// real flows where one call makes the state (an end, its sweep and its reports; an expiry), and otherwise, standing
// for the other home's or a later step's outcome, through K's own table declarations; all are read back through
// `h/read.ts` from a snapshot of the database. Synthetic IDs only.
import { expect } from "bun:test"
import path from "node:path"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { EndEvidence, Validity } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerStatus } from "@opencode/core/acf/interlink/peer/status"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { tmpdir } from "../../../fixture/tmpdir"
import {
  CONTEXT,
  HOST,
  InterlinkPeerTables,
  PEER,
  parts,
  peerRow,
  receipt,
  routes,
  scope,
  session,
  valid,
  validityDouble,
} from "./harness"
import { offline } from "./h/read"
import { plans } from "./h/plans"
import { completion, items, links, meets, record, refusal, scopes, verdicts, type Observation } from "./h/verdicts"

type Made = Effect.Success<ReturnType<typeof parts>>
const words = InterlinkText.peer.status
const Out = InterlinkPeerTables.OutboxTable
const NOW = Date.now()
const TASK = "msg_000000000000FixtureHTask01"
const OTHER = "msg_000000000000FixtureHTask02"
const LATE = "msg_000000000000FixtureHTask03"

const observe = (part: Partial<Observation>): Observation => ({
  status: {},
  rows: {},
  metadata: {},
  facts: {},
  seeded: [],
  ...part,
})
const expectPass = (name: keyof typeof verdicts, observation: Observation) => {
  const verdict = verdicts[name](observation)
  expect(verdict.reason).toBeUndefined()
  expect(verdict.pass).toBe(true)
}
const expectFail = (name: keyof typeof verdicts, observation: Observation, at: string) => {
  const verdict = verdicts[name](observation)
  expect(verdict.pass).toBe(false)
  expect(verdict.reason).toContain(at)
}

let taken = 0
/** K's rows now, as a stopped home's are read: the database copied, then opened read-only by `read.ts`. */
const snapshot = (made: Made) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (made) => Effect.promise(() => made[Symbol.asyncDispose]()),
    )
    const file = path.join(dir.path, `k-${++taken}.db`)
    yield* made.base.db.run(sql`VACUUM INTO ${file}`).pipe(Effect.orDie)
    return offline(file)
  })

/** Clears K's tables and native's peer rows, so one test builds two homes' states in turn. */
const reset = (made: Made) =>
  Effect.gen(function* () {
    for (const table of [
      InterlinkPeerTables.ScopeTable,
      InterlinkPeerTables.ReceiptTable,
      Out,
      InterlinkPeerTables.PeerInterlinkTable,
    ])
      yield* made.base.db.delete(table).run().pipe(Effect.orDie)
  })

/** An outbox row through K's declaration, standing for another flow's outcome (labelled where it is used). */
const outItem = (
  made: Made,
  value: { readonly id: string; readonly kind: string } & Readonly<Record<string, unknown>>,
) =>
  made.base.db
    .insert(Out)
    .values({
      schema_version: 1,
      context: CONTEXT,
      epoch: 1,
      peer_service: PEER,
      local_session: "ses_000000000000FixtureHLocal1",
      delivery: "accepted",
      attempts: 1,
      expires_at: NOW + 3_600_000,
      time_created: NOW,
      ...value,
    } as typeof Out.$inferInsert)
    .run()
    .pipe(Effect.orDie)

const evidence = (peerDecided: boolean) =>
  ({
    contextID: CONTEXT,
    affectedAdmissionIDs: ["admission-peer-fixture"],
    endRecordIDs: ["record-fixture-end"],
    decidedBy: { hostID: HOST, keyRole: "enroll", operation: "revoke" },
    peerDecided,
    observedAt: new Date(0).toISOString(),
  }) as unknown as EndEvidence
const ended: Validity = { type: "ended", stable: true, evidence: evidence(false) }

/**
 * The holder's side of a relationship N ends (K 3.8 at B), through K's real end handler: a read task from the peer
 * with its accepted receipt, decided before the end. `cause` `other` is N's 1a end; `copy` is the copy rule's.
 */
const holderEnd = (made: Made, cause: "other" | "copy") =>
  Effect.gen(function* () {
    const holder = yield* session
    yield* scope(made.base)
    yield* peerRow(made.base, { id: TASK, kind: "task", recipient: holder, admitted: "read" })
    yield* receipt(made.base, { id: TASK, kind: "task", decision: "accepted", sessionID: holder })
    yield* made.base.db
      .update(InterlinkPeerTables.ReceiptTable)
      .set({ time_decided: 2 })
      .where(eq(InterlinkPeerTables.ReceiptTable.id, TASK as never))
      .run()
      .pipe(Effect.orDie)
    const before = yield* snapshot(made)
    if (cause === "other") expect(yield* made.lifetime.apply(PEER, CONTEXT, ended)).toBe("ended")
    else expect(yield* made.lifetime.end(PEER, CONTEXT, "copy", { what: "copy" })).toBe(true)
    return { before, after: yield* snapshot(made) }
  })

const metadata = {
  launch: (id: string, service = PEER) => ({ id, kind: "task", task: id, service, delivery: "accepted" }),
  message: (id: string, service = PEER) => ({ id, kind: "message", service, delivery: "accepted" }),
  return: (id: string, task: string, service = PEER) => ({ id, kind: "return", task, service, delivery: "accepted" }),
  local: (id: string) => ({ id, kind: "task", task: id, recipient: "ses_000000000000FixtureHLocal2" }),
}

routes.live("the predicates read K's own lines: links, refusals, completion, records, items and scopes", () =>
  Effect.gen(function* () {
    const cause = "the listener could not bind: port 4096. (fixture)"
    expect(links(words.links(undefined))).toEqual({ type: "on" })
    expect(links(words.links({ type: "not-joined" }))?.type).toBe("not-joined")
    expect(links(words.links({ type: "starting", since: NOW }))?.type).toBe("starting")
    expect(links(words.links({ type: "failed", cause }))).toEqual({ type: "failed", cause })
    expect(links(words.links({ type: "links-off", since: NOW, cause }))).toEqual({ type: "links-off", cause })
    expect(links(words.links({ type: "links-off", since: NOW, cause: "" }))).toEqual({ type: "links-off", cause: "" })
    expect(links(words.links({ type: "retired", at: NOW }))?.type).toBe("retired")
    // The marker's line is not links-off's, with its time or without.
    expect(links(words.disabled(NOW, "disabled at startup (fixture)"))).toEqual({
      type: "disabled",
      diagnostic: "disabled at startup (fixture)",
    })
    expect(links(words.disabled(undefined, "x"))?.type).toBe("disabled")
    expect(links("Open relationships: 0 tasks sent and accepted there, 0 held here")).toBeUndefined()
    for (const state of [
      { type: "starting", since: NOW },
      { type: "failed", cause },
      { type: "links-off", since: NOW, cause },
      { type: "retired", at: NOW },
      { type: "not-joined" },
    ] as const)
      expect(refusal(InterlinkText.peer.unready(state, false))).toBe(state.type)
    expect(refusal(words.links({ type: "starting", since: NOW }))).toBeUndefined()
    const zero = { scopes: 0, unswept: 0, receipts: 0, pending: 0, open: 0, due: 0, copies: 0 }
    expect(completion(words.completion(NOW, true, { ...zero, scopes: 1 }))).toBe("done")
    expect(completion(words.completion(NOW, true, { ...zero, scopes: 12 }))).toBe("done")
    expect(completion(words.completion(NOW, false, { ...zero, scopes: 2, open: 1, due: 3 }))).toBe("not-done")
    expect(completion(words.links({ type: "retired", at: NOW }))).toBeUndefined()
    expect(items(words.itemsTitle(3))).toBe(3)
    expect(items(words.itemsTitle(0))).toBe(0)
    for (const [state, delivery] of [
      ["open", "owed"],
      ["returned", "accepted"],
      ["stopped", "uncertain"],
      ["closed", "ended"],
    ] as const) {
      const lines = words.record(
        {
          id: TASK,
          kind: "start",
          peer_session: null,
          task_state: state,
          task_reason: state === "closed" ? "relationship ended: here (fixture)" : null,
          delivery,
          expires_at: NOW,
          admission: "accepted",
          time_created: NOW,
          time_closed: null,
          followups: 0,
        } as never,
        "laptop:daily",
      )
      expect(record(lines.join("\n"))).toEqual({ state, delivery })
      expect(meets({ task: state }, lines.join("\n"))).toBe(true)
      expect(meets({ delivery }, lines.join("\n"))).toBe(true)
    }
    // `peers`, from the real view over real scopes: one valid, one ended and swept, one ended by the copy rule unswept.
    const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
    yield* scope(made.base, { context: "host:host-fixture-1" })
    yield* scope(made.base, { context: "host:host-fixture-2", state: "ended", end_cause: "other" })
    yield* scope(made.base, { context: "host:host-fixture-3", state: "ended", end_cause: "copy" })
    yield* made.base.db
      .update(InterlinkPeerTables.ScopeTable)
      .set({ swept: true })
      .where(eq(InterlinkPeerTables.ScopeTable.context, "host:host-fixture-2"))
      .run()
      .pipe(Effect.orDie)
    yield* made.base.db
      .update(InterlinkPeerTables.ScopeTable)
      .set({ swept: false })
      .where(eq(InterlinkPeerTables.ScopeTable.context, "host:host-fixture-3"))
      .run()
      .pipe(Effect.orDie)
    const view = yield* InterlinkPeerStatus.make(made.base, made.sendPart.outbox)
    const text = (yield* view.peers()).join("\n")
    expect(links(text)?.type).toBe("on")
    expect(items(text)).toBe(0)
    const listed = scopes(text)
    expect(listed.map((line) => [line.context, line.state, line.cause, line.swept])).toEqual([
      ["host:host-fixture-2", "ended", "other", true],
      ["host:host-fixture-3", "ended", "copy", false],
    ])
    // Not every listed scope is ended and swept: the wait goes on.
    expect(meets({ scopes: "ended" }, text)).toBe(false)
    expect(meets({ scopes: "ended" }, listed.length > 0 ? text.replace(" · not swept", "") : text)).toBe(true)
  }),
)

routes.live("the plans and the verdicts name the same cases, and a judged-on case has a plan", () =>
  Effect.sync(() => {
    expect(Object.keys(plans).sort()).toEqual(Object.keys(verdicts).sort())
    for (const plan of Object.values(plans)) {
      if (plan.judgedOn !== undefined) expect(plans[plan.judgedOn].steps.length).toBeGreaterThan(0)
      // A cut waited for or released was armed first, at a start or on the running home.
      const armed = new Set<string>()
      for (const step of plan.steps) {
        if (step.step === "start") for (const cut of step.boot?.cuts ?? []) armed.add(cut.cut)
        if (step.step === "arm") armed.add(step.cut.cut)
        if (step.step === "reached" || step.step === "release") expect(armed.has(step.cut)).toBe(true)
      }
    }
  }),
)

routes.live(
  "K-H-SMOKE and K-T-COLLECTOR: done and the launch corpus pass; a completion NOT done, or a message as a launch, fails",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
      // A's records after the run (the other home's reports, merged): declaration rows.
      yield* outItem(made, {
        id: TASK,
        kind: "task",
        task_state: "returned",
        return_id: "msg_000000000000FixtureHRet001",
      })
      yield* outItem(made, { id: OTHER, kind: "start", peer_session: "ses_000000000000FixtureHStart1" })
      yield* outItem(made, { id: "msg_000000000000FixtureHMsg001", kind: "message" })
      yield* outItem(made, { id: LATE, kind: "task", task_state: "cancelled" })
      const atA = yield* snapshot(made)
      yield* reset(made)
      // B's after its retirement: its receipts, and its scope ended and swept.
      for (const [id, kind] of [
        [TASK, "task"],
        [OTHER, "start"],
        ["msg_000000000000FixtureHMsg001", "message"],
        [LATE, "task"],
      ] as const)
        yield* receipt(made.base, { id, kind, decision: "accepted" })
      yield* outItem(made, {
        id: "msg_000000000000FixtureHRet001",
        kind: "return",
        task: TASK,
        peer_service: "service-fixture-a",
      })
      yield* scope(made.base, { state: "ended", end_cause: "other" })
      yield* made.base.db.update(InterlinkPeerTables.ScopeTable).set({ swept: true }).run().pipe(Effect.orDie)
      const atB = yield* snapshot(made)
      const zero = { scopes: 1, unswept: 0, receipts: 0, pending: 0, open: 0, due: 0, copies: 0 }
      const run = observe({
        status: {
          "a.linked": words.links(undefined),
          "b.linked": words.links(undefined),
          "b.retired": [words.links({ type: "retired", at: NOW }), words.completion(NOW, true, zero)].join("\n"),
        },
        rows: { a: atA, b: atB },
        metadata: {
          task: metadata.launch(TASK),
          start: metadata.launch(OTHER),
          queued: metadata.launch(LATE),
          message: metadata.message("msg_000000000000FixtureHMsg001"),
          return: metadata.return("msg_000000000000FixtureHRet001", TASK, "service-fixture-a"),
        },
        facts: { "a.service": "service-fixture-a", "b.service": PEER },
      })
      expectPass("K-H-SMOKE", run)
      expectPass("K-T-COLLECTOR", run)
      expectFail(
        "K-H-SMOKE",
        observe({
          ...run,
          status: {
            ...run.status,
            "b.retired": [
              words.links({ type: "retired", at: NOW }),
              words.completion(NOW, false, { ...zero, unswept: 1 }),
            ].join("\n"),
          },
        }),
        "completion line reads done",
      )
      expectFail(
        "K-T-COLLECTOR",
        observe({ ...run, metadata: { ...run.metadata, message: { ...run.metadata["message"]!, kind: "task" } } }),
        'kind "task" exactly when it launched',
      )
    }),
)

routes.live(
  "K-FI-NH1 (d): the held send wrote nothing, and a native send still runs; a row from the held send, or a remote `local`, fails",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
      const empty = yield* snapshot(made)
      yield* outItem(made, { id: TASK, kind: "task", delivery: "owed", attempts: 0 })
      const one = yield* snapshot(made)
      yield* outItem(made, { id: OTHER, kind: "task", delivery: "owed", attempts: 0 })
      const two = yield* snapshot(made)
      const held = observe({
        status: {
          "held.own": words.links({ type: "starting", since: NOW }),
          "held.send": InterlinkText.peer.unready({ type: "starting", since: NOW }, false),
          "linked.own": words.links(undefined),
        },
        rows: { a: one },
        metadata: { after: metadata.launch(TASK) },
        facts: { "b.service": PEER },
      })
      expectPass("K-FI-NH1 (d) held", held)
      expectFail("K-FI-NH1 (d) held", observe({ ...held, rows: { a: two } }), "the refused send wrote nothing")
      // Recovered: linked after exactly one failure; no failure, or two, is not this case.
      const recovered = observe({
        status: { "recovered.own": words.links(undefined) },
        rows: { a: one },
        metadata: { recovered: metadata.launch(TASK) },
        facts: { "b.service": PEER, "a.storage.failed": 1 },
      })
      expectPass("K-FI-NH1 (d) recovered", recovered)
      for (const count of [0, 2])
        expectFail(
          "K-FI-NH1 (d) recovered",
          observe({ ...recovered, facts: { ...recovered.facts, "a.storage.failed": count } }),
          "exactly one failure",
        )
      expectFail(
        "K-FI-NH1 (d) recovered",
        observe({
          ...recovered,
          status: { "recovered.own": words.links({ type: "failed", cause: "the fixture's failure" }) },
        }),
        "the links line reads on",
      )
      // Storage short of K's: one of its tables absent, as `read.ts` reports it.
      yield* made.base.db.run(sql`DROP TABLE _acf_interlink_in`).pipe(Effect.orDie)
      const partial = yield* snapshot(made)
      expect(partial.present).toMatchObject({ receipts: false, outbox: true })
      expectFail("K-FI-NH1 (d) held", observe({ ...held, rows: { a: partial } }), "K's storage complete")
      const failed = observe({
        status: {
          "failed.own": words.links({ type: "failed", cause: "the fixture's failure" }),
          "failed.send": InterlinkText.peer.unready({ type: "failed", cause: "the fixture's failure" }, false),
        },
        rows: { a: empty },
        metadata: { local: metadata.local("msg_000000000000FixtureHLoc001") },
        facts: { "a.prepass.failed": 2 },
      })
      expectPass("K-FI-NH1 (d) failed", failed)
      expectFail(
        "K-FI-NH1 (d) failed",
        observe({ ...failed, metadata: { local: metadata.launch("msg_000000000000FixtureHLoc001") } }),
        "a local task still runs natively",
      )
      // Recovered after one failure, as the plan's cut at `k.branch.after-storage` gave: not this case.
      expectFail(
        "K-FI-NH1 (d) failed",
        observe({ ...failed, facts: { "a.prepass.failed": 1 } }),
        "both attempts failed",
      )
    }),
)

routes.live(
  "K-FI-NH12 (c) and its control over K's real end and sweep: each passes its own side and fails the other's",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
      const { before, after } = yield* holderEnd(made, "other")
      const part = {
        status: { "off.own": words.links({ type: "links-off", since: NOW, cause: "the listener is off (fixture)" }) },
        metadata: { inbound: metadata.launch(TASK, "service-fixture-a") },
        facts: { "b.service": PEER },
      }
      expectPass("K-FI-NH12 (c)", observe({ ...part, rows: { a: after } }))
      expectFail("K-FI-NH12 (c)", observe({ ...part, rows: { a: before } }), "its scope with B ended and swept")
      // Ended but not swept, and the task closed for another reason (declaration updates): neither is the sweep's end.
      yield* made.base.db.update(InterlinkPeerTables.ScopeTable).set({ swept: false }).run().pipe(Effect.orDie)
      const unswept = yield* snapshot(made)
      expectFail("K-FI-NH12 (c)", observe({ ...part, rows: { a: unswept } }), "its scope with B ended and swept")
      yield* made.base.db.update(InterlinkPeerTables.ScopeTable).set({ swept: true }).run().pipe(Effect.orDie)
      yield* made.base.db
        .update(InterlinkPeerTables.PeerInterlinkTable)
        .set({ reason: "cancelled by its caller" })
        .where(eq(InterlinkPeerTables.PeerInterlinkTable.id, TASK as never))
        .run()
        .pipe(Effect.orDie)
      const otherwise = yield* snapshot(made)
      expectFail("K-FI-NH12 (c)", observe({ ...part, rows: { a: otherwise } }), '"relationship ended"')
      expectPass("K-FI-NH12 (c) control", observe({ ...part, rows: { a: before } }))
      expectFail("K-FI-NH12 (c) control", observe({ ...part, rows: { a: after } }), "still valid")
      // A verdict names the seeded rows it read, and only those.
      const seeded = verdicts["K-FI-NH12 (c) control"](observe({ ...part, rows: { a: before }, seeded: [TASK, LATE] }))
      expect(seeded.seeded).toEqual([TASK])
    }),
)

routes.live("K-FI-NH12 (f): owed while off and sent once after; a receipt written while off fails", () =>
  Effect.gen(function* () {
    const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
    const report = (delivery: "owed" | "accepted", attempts: number) =>
      Effect.gen(function* () {
        yield* reset(made)
        yield* outItem(made, { id: "msg_000000000000FixtureHRet002", kind: "return", task: TASK, delivery, attempts })
        yield* outItem(made, {
          id: "msg_000000000000FixtureHNote01",
          kind: "notice",
          task: OTHER,
          notice_key: "close",
          delivery,
          attempts,
        })
        return yield* snapshot(made)
      })
    const off = yield* report("owed", 0)
    const after = yield* report("accepted", 1)
    yield* reset(made)
    yield* outItem(made, { id: TASK, kind: "task", task_state: "returned" })
    yield* outItem(made, { id: OTHER, kind: "task", task_state: "stopped" })
    yield* outItem(made, { id: LATE, kind: "task" })
    const atB = yield* snapshot(made)
    yield* reset(made)
    yield* outItem(made, {
      id: "msg_000000000000FixtureHRet002",
      kind: "return",
      task: TASK,
      delivery: "owed",
      attempts: 0,
    })
    yield* outItem(made, {
      id: "msg_000000000000FixtureHNote01",
      kind: "notice",
      task: OTHER,
      notice_key: "close",
      delivery: "owed",
      attempts: 0,
    })
    yield* receipt(made.base, { id: LATE, kind: "task", decision: "accepted" })
    const decidedWhileOff = yield* snapshot(made)
    const run = observe({
      status: { "off.own": words.links({ type: "links-off", since: NOW, cause: "" }) },
      rows: { "a.off": off, a: after, b: atB },
      metadata: { t1: metadata.launch(TASK), t2: metadata.launch(OTHER), t3: metadata.launch(LATE) },
    })
    expectPass("K-FI-NH12 (f)", run)
    expectFail(
      "K-FI-NH12 (f)",
      observe({ ...run, rows: { ...run.rows, "a.off": decidedWhileOff } }),
      "no receipt at A for B's new task",
    )
  }),
)

routes.live(
  "K-FI-NH7 / BARRIER / H2a over K's real end: the commit and interrupt sides pass; a helper that published before the release, a receipt on the interrupted side, or a warm task the end left open, fails",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
      const { after } = yield* holderEnd(made, "other")
      const commit = observe({
        rows: { a: after },
        metadata: { t: metadata.launch(TASK, "service-fixture-a") },
        facts: { "b.service": PEER, "helper.result": "retired", "helper.before-release": false },
      })
      expectPass("K-FI-NH7 / BARRIER / H2a: commit", commit)
      expectPass(
        "K-FI-NH7 / BARRIER / H2a: commit",
        observe({ ...commit, facts: { ...commit.facts, "helper.result": "busy", "helper.retried.result": "retired" } }),
      )
      expectFail(
        "K-FI-NH7 / BARRIER / H2a: commit",
        observe({ ...commit, facts: { ...commit.facts, "helper.before-release": true } }),
        "published only after A's commit",
      )
      // The interrupt side: the warm task A's holder kept open is the one the end cancelled; the interrupted one left
      // nothing.
      const interrupted = observe({
        rows: { a: after },
        metadata: {
          t: metadata.launch("msg_000000000000FixtureHIntr01", "service-fixture-a"),
          warm: metadata.launch(TASK, "service-fixture-a"),
        },
        facts: { "b.service": PEER, "helper.result": "retired" },
      })
      expectPass("K-FI-NH7 / BARRIER / H2a: interrupt", interrupted)
      expectFail(
        "K-FI-NH7 / BARRIER / H2a: interrupt",
        observe({
          ...interrupted,
          metadata: { ...interrupted.metadata, t: metadata.launch(TASK, "service-fixture-a") },
        }),
        "no receipt for the interrupted decision",
      )
      // A warm task the end did not cancel (the plan's old message, never an open relationship) fails.
      expectFail(
        "K-FI-NH7 / BARRIER / H2a: interrupt",
        observe({
          ...interrupted,
          metadata: {
            ...interrupted.metadata,
            warm: metadata.launch("msg_000000000000FixtureHWarm01", "service-fixture-a"),
          },
        }),
        "the inbound task msg_000000000000FixtureHWarm01 is cancelled",
      )
    }),
)

routes.live("K-FI-S83 over K's real ends at both homes: passes; the peer ended 'at once' fails", () =>
  Effect.gen(function* () {
    const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
    // A, the caller that left: its accepted task's view closed by its own end and sweep.
    const caller = yield* session
    yield* scope(made.base)
    yield* outItem(made, { id: TASK, kind: "task", local_session: caller, admission: "accepted", task_state: "open" })
    expect(yield* made.lifetime.end(PEER, CONTEXT, "other", { what: "retired" })).toBe(true)
    const atA = yield* snapshot(made)
    yield* reset(made)
    // B, the holder: N's end applied at its own boot.
    const { before, after } = yield* holderEnd(made, "other")
    const zero = { scopes: 1, unswept: 0, receipts: 0, pending: 0, open: 0, due: 0, copies: 0 }
    const run = observe({
      status: { "a.peers": [words.links({ type: "retired", at: NOW }), words.completion(NOW, true, zero)].join("\n") },
      rows: { "b.before": before, a: atA, b: after },
      metadata: { t: metadata.launch(TASK) },
      facts: { "a.service": PEER },
    })
    expectPass("K-FI-S83", run)
    expectFail(
      "K-FI-S83",
      observe({ ...run, rows: { ...run.rows, "b.before": after } }),
      "before its boot: the relationship still valid",
    )
  }),
)

routes.live("K-FI-END-COPY-OWNER over K's real copy end: passes; an inherited scope ended `other` fails", () =>
  Effect.gen(function* () {
    const made = yield* parts("classified", { validity: validityDouble(() => valid).read })
    const copy = (yield* holderEnd(made, "copy")).after
    yield* reset(made)
    const other = (yield* holderEnd(made, "other")).after
    yield* reset(made)
    yield* scope(made.base)
    const atB = yield* snapshot(made)
    yield* outItem(made, {
      id: TASK,
      kind: "task",
      task_state: "returned",
      return_id: "msg_000000000000FixtureHRet003",
    })
    const atA = yield* snapshot(made)
    const run = observe({
      rows: { copy, b: atB, a: atA },
      metadata: { t: metadata.launch(TASK), return: metadata.return("msg_000000000000FixtureHRet003", TASK) },
      facts: { "a.service": PEER, "b.service": "service-fixture-b-original", "copy.service": "service-fixture-b-copy" },
    })
    expectPass("K-FI-END-COPY-OWNER", run)
    expectFail("K-FI-END-COPY-OWNER", observe({ ...run, rows: { ...run.rows, copy: other } }), "ended (copy)")
  }),
)

routes.live(
  "K-FI-NH10 over K's real expiry and copy end: passes; the copy sending, an exposed expiry, either home's notice in the other's form, or a late boot fails or is inconclusive",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("classified", {
        validity: validityDouble(() => valid).read,
        peer: { ordinaryPeriodMs: 1, restartGraceMs: 0 },
      })
      // The original A at the copy: its owed item, its inline attempt at the stopped B claimed (counted, with its claim
      // time) and refused before any byte. Then the copy while its links are off: its inbound task untouched and the
      // owed item expired by K's own expiry, unexposed, its view closed "not delivered".
      const holder = yield* session
      const owedAs = (delivery: "owed" | "uncertain") =>
        Effect.gen(function* () {
          yield* reset(made)
          yield* scope(made.base)
          yield* peerRow(made.base, { id: TASK, kind: "task", recipient: holder, admitted: "read" })
          yield* outItem(made, {
            id: LATE,
            kind: "task",
            delivery,
            task_state: "open",
            attempts: 1,
            first_sent_at: NOW - 5_000,
            expires_at: NOW + 60_000,
            local_session: holder,
          })
        })
      const expired = Effect.gen(function* () {
        yield* made.base.db
          .update(Out)
          .set({ expires_at: 1 })
          .where(eq(Out.id, LATE as never))
          .run()
          .pipe(Effect.orDie)
        expect(yield* made.dispatch.expire()).toBe(1)
      })
      yield* owedAs("owed")
      const copied = yield* snapshot(made)
      yield* expired
      const off = yield* snapshot(made)
      expect(off.outbox.find((row) => row.id === LATE)?.task_local).toBe("not-delivered")
      // Confusables: the copy made an attempt of its own; an item exposed (uncertain) at its expiry keeps its view open.
      yield* made.base.db
        .update(Out)
        .set({ attempts: 2 })
        .where(eq(Out.id, LATE as never))
        .run()
        .pipe(Effect.orDie)
      const sent = yield* snapshot(made)
      yield* owedAs("uncertain")
      yield* expired
      const exposed = yield* snapshot(made)
      expect(exposed.outbox.find((row) => row.id === LATE)?.task_state).toBe("open")
      yield* reset(made)
      // The copy after its fresh enrolment: K's copy rule.
      const copy = (yield* holderEnd(made, "copy")).after
      yield* reset(made)
      // The original A: its relationship and the task it holds.
      yield* scope(made.base)
      yield* peerRow(made.base, { id: TASK, kind: "task", recipient: holder, admitted: "read" })
      const original = yield* snapshot(made)
      const run = observe({
        status: {
          "copy.off.own": words.links({ type: "links-off", since: NOW, cause: "this home is a copy (fixture)" }),
        },
        rows: { "a.copied": copied, "copy.off": off, copy, a: original },
        metadata: { inbound: metadata.launch(TASK, "service-fixture-b"), owed: metadata.launch(LATE) },
        facts: {
          "b.service": PEER,
          "a.service": "service-fixture-a",
          "copy.service": "service-fixture-a-copy",
          "a.started": NOW + 10_000,
          "copy.started": NOW + 20_000,
          "copy.expiry": 1,
          "copy.expiry.off": 1,
          "a.expiry": 1,
          "a.expiry.last": 1,
          "a.expiry.off": 0,
        },
      })
      const facts = (more: Observation["facts"]) => observe({ ...run, facts: { ...run.facts, ...more } })
      expectPass("K-FI-NH10", run)
      expectFail("K-FI-NH10", observe({ ...run, rows: { ...run.rows, "copy.off": sent } }), "it sent nothing")
      expectFail("K-FI-NH10", observe({ ...run, rows: { ...run.rows, "copy.off": exposed } }), "expired unexposed")
      expectFail("K-FI-NH10", facts({ "copy.expiry.off": 0 }), "naming its links off")
      expectFail("K-FI-NH10", facts({ "a.expiry.off": 1 }), "not links off")
      expectFail("K-FI-NH10", facts({ "a.expiry.last": 0 }), "naming its last attempt")
      expectFail("K-FI-NH10", facts({ "a.expiry": 2 }), "one expiry notice")
      // A boot after the period ended: its notice may take the restart form, so the run is judged inconclusive.
      const late = verdicts["K-FI-NH10"](facts({ "copy.started": NOW + 70_000 }))
      expect(late.pass).toBe(false)
      expect(late.reason).toBeUndefined()
      expect(late.inconclusive).toContain("restart form")
      // The plan arms the expiry reply at both homes.
      const replies = plans["K-FI-NH10"].steps.filter(
        (step) => step.step === "reply" && step.to === "was not delivered",
      )
      expect(replies.map((step) => (step.step === "reply" ? step.home : undefined)).sort()).toEqual(["a", "copy"])
    }),
)

routes.live("a verdict names the record its run did not make", () =>
  Effect.sync(() => {
    const verdict = verdicts["K-FI-NH12 (c)"](observe({ status: {} }))
    expect(verdict.pass).toBe(false)
    expect(verdict.reason).toBe('the run did not record fact "b.service"')
    expect(verdict.checks).toEqual([])
  }),
)
