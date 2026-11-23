// ACF: CP-ocp-113 slice 7 (b) (CP 2.11, 2.12, 2.16; K 8.1, 8.2; the lead's decision on revision 8.4, form (a)).
// `session_status`'s remote rows: the own view's tasks sent elsewhere and its link line; the unverified summary;
// another service's sessions through `query`, "waiting for its user" included; an outbox task's record only to its
// own session (C15); `peers`, from memory below `stored`, with the one rollback-completion predicate; and the
// refusals of K-T-STATUS-GRAMMAR. One discriminating pair per condition. Synthetic IDs only.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { AcfInterlinkView } from "@opencode/schema/acf-interlink-view"
import { InterlinkWindow } from "@opencode/core/acf/interlink/window"
import { Database } from "@opencode/core/database/database"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import type { NetworkInput, SessionID } from "@opencode/core/acf/interlink/contract"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { AcfInterlinkPlugin } from "@opencode/core/acf/interlink/plugin"
import type { QueryAnswer, QueryRequest } from "@opencode/core/acf/interlink/network/contract"
import type { InterlinkPeerDispatch } from "@opencode/core/acf/interlink/peer/dispatch"
import { InterlinkPeerStatus } from "@opencode/core/acf/interlink/peer/status"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { SessionMessage } from "@opencode/core/session/message"
import { call, enabled, location, party, text, withDir } from "../harness"
import {
  CONTEXT,
  HOST,
  InterlinkPeerScope,
  InterlinkPeerTables,
  OWN,
  PEER,
  partial,
  parts,
  peerRow,
  routes,
  scope,
  session,
  valid,
  validityDouble,
} from "./harness"
import { A, fact } from "./receive.fixtures"
import {
  OTHER,
  REMOTE,
  at,
  descriptor,
  doubles,
  home,
  inputOf,
  linkedUp,
  outbox,
  reference,
  running,
} from "./remote.fixtures"

const Out = InterlinkPeerTables.OutboxTable
const Scopes = InterlinkPeerTables.ScopeTable
const KEY = InterlinkPeerScope.scopeKey(PEER, CONTEXT)
const HOLDER = "ses_000000000000FixtureHold001" as SessionID
const identity = { agentID: "principal" } as unknown as AcfAgentIdentity.Info
const time = InterlinkText.localTime
const retired = {
  type: "retired",
  own: {
    ...OWN,
    homeGrantID: "grant-fixture",
    context: CONTEXT,
    admission: "admission-own-fixture",
    profile: "local-1a-v1",
  },
  endRecordID: "record-fixture",
  revokedAt: 0,
} as unknown as NetworkInput["fact"]

type Made = Effect.Success<ReturnType<typeof parts>>
const statusOf = (made: Made) => InterlinkPeerStatus.make(made.base, made.sendPart.outbox)
const sent = (made: Made, caller: SessionID) =>
  Effect.gen(function* () {
    const written = yield* made.dispatch.enqueue({
      kind: "task",
      caller,
      call: { message: SessionMessage.ID.create(), call: "call_status_fixture" },
      service: PEER,
      host: HOST,
      context: CONTEXT as never,
      session: HOLDER,
      body: { kind: "task", payload: { text: "please do it", delivery: "queue" } },
      attestation: { sessionID: caller, projectID: "project-fixture", scope: "authorship" },
      identity,
      resources: ["principal"],
    })
    return (written as { row: InterlinkPeerDispatch.OutRow }).row
  })

routes.live(
  "revision 8.4, form (a), pair: a relationship N could not verify gives one summary line in the own view and its own `peers` line; with none, neither appears",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("linked", { validity: validityDouble(() => valid).read })
      const caller = yield* session
      const row = yield* sent(made, caller)
      yield* made.base.db
        .update(Out)
        .set({ last_observation: { type: "notSent", observation: "connection refused (fixture)" } })
        .where(eq(Out.id, row.id))
        .run()
        .pipe(Effect.orDie)
      const status = yield* statusOf(made)
      // The confusable side: the same relationship, verified.
      const quiet = yield* status.own(caller)
      expect(quiet[0]).toContain("Open tasks you sent to other services: 1")
      expect(quiet).toContain("Links to other services: on.")
      expect(quiet.join("\n")).not.toContain("could not be verified")
      const calm = yield* status.peers()
      expect(calm.join("\n")).not.toContain("could not be verified")
      expect(calm.join("\n")).toContain("the link's last diagnostic: connection refused (fixture)")
      // N's typed failure for that scope, since 1,000.
      made.base.peer.unverified.set(KEY, { since: 1_000, observation: "identity mismatch (fixture)" })
      expect(yield* status.own(caller)).toContain(
        `1 relationship could not be verified since ${time(1_000)} (see session_status peers).`,
      )
      const listed = (yield* status.peers()).join("\n")
      expect(listed).toContain(`could not be verified since ${time(1_000)}: identity mismatch (fixture)`)
    }),
)

routes.live(
  "CP 2.12, the completion predicate pair: a retired home shows done only when every scope is ended and swept and nothing is left; otherwise NOT done, naming what is left, and a scope with no proof of its end",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("retired", { fact: retired })
      yield* scope(made.base, { state: "ended", end_cause: "other" })
      yield* made.base.db.update(Scopes).set({ swept: true }).run().pipe(Effect.orDie)
      const status = yield* statusOf(made)
      // revokedAt 0 is printed as its instant, not as "unknown".
      const done = (yield* status.peers()).join("\n")
      expect(done).toContain(`Retired at ${time(0)}: local completion done (1 scope ended and swept`)
      // The confusable side: one open peer task held here, and a scope this retirement did not end.
      const holder = yield* session
      yield* peerRow(made.base, {
        id: "msg_000000000000FixtureStat001",
        kind: "task",
        recipient: holder,
        admitted: "read",
      })
      yield* scope(made.base, { service: "service-fixture-c" })
      const left = (yield* status.peers()).join("\n")
      expect(left).toContain(`Retired at ${time(0)}: local completion NOT done (`)
      expect(left).toContain("1 open peer task(s)")
      expect(left).toContain("1 scope(s) not ended and swept")
      expect(left).toContain("no proof of its end here")
      expect(left).toContain("Restart this build so it can finish")
      // One condition at a time: with the other scope gone, the open task alone keeps it NOT done; returned, done.
      yield* made.base.db.delete(Scopes).where(eq(Scopes.peer_service, "service-fixture-c")).run().pipe(Effect.orDie)
      const held = (yield* status.peers()).join("\n")
      expect(held).toContain("local completion NOT done (1 open peer task(s))")
      yield* made.base.db
        .update(InterlinkPeerTables.PeerInterlinkTable)
        .set({ state: "returned" })
        .run()
        .pipe(Effect.orDie)
      expect((yield* status.peers()).join("\n")).toContain("local completion done (1 scope ended and swept")
      // K-FI-NH4 (x2), rendered: a kept peer input still holding its replay copy keeps it NOT done; cleared, done.
      yield* peerRow(made.base, {
        id: "msg_000000000000FixtureCopy01",
        kind: "message",
        recipient: holder,
        admitted: "admitted",
      })
      expect((yield* status.peers()).join("\n")).toContain(
        "local completion NOT done (1 peer input(s) still holding a replay copy)",
      )
      yield* made.base.db.update(InterlinkPeerTables.PeerInterlinkTable).set({ payload: null }).run().pipe(Effect.orDie)
      expect((yield* status.peers()).join("\n")).toContain("local completion done (1 scope ended and swept")
    }),
)

routes.live(
  "CP 2.11, `peers` below `stored` answers from memory: being set up, a failed setup with its step, and links off with N's cause",
  () =>
    Effect.gen(function* () {
      const made = yield* parts("storing")
      const status = yield* statusOf(made)
      const setting = yield* status.peers()
      expect(setting).toContain("Cross-service records here: being set up.")
      expect(setting.join("\n")).not.toContain("Items to other services")
      made.base.peer.failed = { step: "storage", cause: "disk full (fixture)\nat stack", since: 1_000 }
      const failed = yield* status.peers()
      expect(failed.join("\n")).toContain(
        "setup failed at storage: disk full (fixture). Restarting this service tries again.",
      )
      // The own view's failure line: the cause's first line only, never its stack.
      expect(failed[0]).toBe(
        "Links to other services: did not start: disk full (fixture). Restarting this service tries again.",
      )
      // Links off with N's cause in K's state (the fixture's fact is `active`), shown as given. The disable-startup
      // marker, with the fact `absent`, is `status-marker.test.ts`'s.
      made.base.peer.failed = undefined
      made.base.peer.readiness = "links-off"
      made.base.peer.unavailable = {
        cause: "not-active",
        observation: "peer links are turned off here (fixture)",
        since: 1_000,
      }
      expect((yield* status.peers())[0]).toBe(
        `Links to other services: off since ${time(1_000)}: peer links are turned off here (fixture).`,
      )
    }),
)

// The real tool path: a linked home with N's doubles, B answering reads through `reader`.
let waiting = true
/** B's list: more after this page; a `partial` one (slice 8, finding 6); or every session listed. */
let listShape: "more" | "partial" | "complete" = "more"
const reader = (request: QueryRequest): QueryAnswer | undefined => {
  if (request.kind === "session")
    return {
      kind: "session",
      at,
      session:
        request.sessionID === REMOTE
          ? {
              descriptor: descriptor(),
              activity: running(waiting ? { since: at, asks: 2 } : undefined),
              lastActivity: at,
              openTasks: [],
              openTaskCount: 0,
              openTasksComplete: true,
            }
          : null,
    }
  if (request.kind === "list")
    return {
      kind: "list",
      at,
      sessions: [{ descriptor: descriptor(), activity: { state: "idle", inputUnread: true } }],
      // A partial page may carry a cursor too: the cue still takes precedence over "more exist".
      nextAfter: listShape === "complete" ? null : REMOTE,
      ...(listShape === "partial" ? { partial: true as const } : {}),
    }
  if (request.kind === "task")
    return {
      kind: "task",
      at,
      task: {
        type: "decided",
        id: request.id,
        receipt: {} as never,
        task: { returnText: { type: "available", text: "the table is made", source: "outbox" } } as never,
        observedAt: at,
      },
    }
  return undefined
}
const linked = doubles({ "workstation:daily": [A] }, "principal", reader)

home(linked.network).live(
  'K 8.1, a session on another service, as it reports it: the named test pair for "waiting for its user", with local and remote IDs in one call',
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        expect(yield* linkedUp).toBe("linked")
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        expect(yield* inputOf(a, "session_status")).toBe(AcfInterlinkPlugin.RemoteStatusInput)
        waiting = true
        const asked = text(
          yield* call(a, "session_status", { mode: "session", sessionIDs: [b.session.id, reference(A, REMOTE)] }),
        )
        expect(asked).toContain(b.session.id)
        expect(asked).toContain(`principal@fixture:${REMOTE} on`)
        expect(asked).toContain(`waiting for its user (2 asks since ${time(Date.parse(at))})`)
        // The confusable side: running, with no ask pending.
        waiting = false
        const plain = text(yield* call(a, "session_status", { mode: "session", sessionIDs: [REMOTE], service: A }))
        expect(plain).toContain("running")
        expect(plain).not.toContain("waiting for its user")
        // `active` with `service`: B's list; more exist.
        const listed = text(yield* call(a, "session_status", { mode: "active", service: "workstation:daily" }))
        expect(listed).toContain("may contact, as it reports them: 1")
        expect(listed).toContain("idle · input not yet read")
        expect(listed).toContain("More sessions exist there")
        expect(listed).not.toContain("Older contactable sessions may exist")
        // A `partial` list (slice 8, finding 6): native's cue, remote (no session-search tail, which cannot reach
        // another service), not "more exist"; a complete one: neither.
        listShape = "partial"
        const partial = text(yield* call(a, "session_status", { mode: "active", service: "workstation:daily" }))
        expect(partial).toContain(
          "Older contactable sessions may exist there: name one by its exact ID with `service`.",
        )
        expect(partial).not.toContain(InterlinkText.status.olderMayExist)
        expect(partial).not.toContain("session search")
        expect(partial).not.toContain("More sessions exist there")
        listShape = "complete"
        const complete = text(yield* call(a, "session_status", { mode: "active", service: "workstation:daily" }))
        expect(complete).toContain("may contact, as it reports them: 1")
        expect(complete).not.toContain("Older contactable sessions may exist")
        expect(complete).not.toContain("More sessions exist there")
        listShape = "more"
        expect(yield* outbox).toHaveLength(0)
      }),
    ),
)

home(linked.network).live(
  "K-T-C15 pair: an outbox task's record is shown to the session that sent it, with the return's text when asked, and to no other session; a native task ID still reads natively; `report` counts remote tasks apart",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* linkedUp
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "make the table" })
        const row = (yield* outbox)[0]!
        const own = text(yield* call(a, "session_status", { mode: "task", task: row.id }))
        expect(own).toContain(`Task ${row.id}, sent to ${REMOTE} on`)
        expect(own).toContain("make the table")
        const withReturn = text(yield* call(a, "session_status", { mode: "task", task: row.id, return: true }))
        expect(withReturn).toContain("the table is made")
        const other = text(yield* call(b, "session_status", { mode: "task", task: row.id }))
        expect(other).toContain("not visible; only its two parties may read it")
        expect(other).not.toContain("make the table")
        // A native ID is not K's: native's own answer.
        const native = text(yield* call(a, "session_status", { mode: "task", task: "msg_000000000000FixtureNone01" }))
        expect(native).not.toContain("not visible; only its two parties")
        expect(native).not.toContain("sent to")
        const report = text(yield* call(a, "session_status", { mode: "report" }))
        expect(report).toContain("Tasks sent to other services, counted apart from local ones")
      }),
    ),
)

home(linked.network).live(
  "K-T-STATUS-GRAMMAR, the refusals: `return` outside a task, a task named with `service`, `service` outside session and active, and a reference naming another service than `service`; nothing is read",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* linkedUp
        const reads = linked.log.reads.length
        const a = yield* party(yield* location(dir), "principal")
        expect(text(yield* call(a, "session_status", { mode: "active", return: true }))).toContain(
          '`return` applies only to mode "task". Nothing was read.',
        )
        expect(
          text(yield* call(a, "session_status", { mode: "task", task: "msg_000000000000FixtureNone01", service: A })),
        ).toContain("A task is named by its own ID")
        expect(text(yield* call(a, "session_status", { mode: "report", service: A }))).toContain(
          '`service` applies to modes "session" and "active". Nothing was read.',
        )
        expect(
          text(
            yield* call(a, "session_status", { mode: "session", sessionIDs: [reference(A, REMOTE)], service: OTHER }),
          ),
        ).toContain("names a different service")
        expect(linked.log.reads).toHaveLength(reads)
      }),
    ),
)

// The view before CP-ocp-113, as an older client decodes it: no `peerTasks`.
const OldInfo = Schema.Struct({
  root: AcfInterlinkView.Info.fields.root,
  counts: AcfInterlinkView.Info.fields.counts,
  tasks: Schema.Array(AcfInterlinkView.Task),
})
home(linked.network).live(
  "K-T-VIEWS pair: tasks with other services come in their own list beside unchanged native tasks, which an older decoder still reads; with none the response has no new key",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* linkedUp
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        // The confusable side first: nothing with another service, so today's response exactly.
        const before = yield* InterlinkWindow.read(a.session.id)
        expect("peerTasks" in before).toBe(false)
        yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "make the table" })
        const db = (yield* Database.Service).db
        yield* peerRow({ db } as never, { id: "msg_000000000000FixtureHeld01", kind: "task", recipient: a.session.id })
        const view = yield* InterlinkWindow.read(a.session.id)
        // The held task is native work here (its holder is local), with no other party; its peer entry names the service.
        const held = view.tasks.find((entry) => entry.id === "msg_000000000000FixtureHeld01")
        expect(held).toMatchObject({ holder: a.session.id })
        expect(held?.other).toBeUndefined()
        expect(view.counts[a.session.id]).toEqual({ open: 1 })
        const sent = view.peerTasks?.find((entry) => entry.direction === "sent")
        expect(sent).toMatchObject({
          kind: "task",
          sessionID: a.session.id,
          service: A,
          holder: REMOTE,
          delivery: "owed",
        })
        expect(sent?.reference).toBe(reference(A, REMOTE))
        expect(String(view.peerTasks?.find((entry) => entry.direction === "held")?.id)).toBe(
          "msg_000000000000FixtureHeld01",
        )
        // Both decoders read it: the new one with the peer list, the older one with the same native entries.
        const encoded = JSON.parse(JSON.stringify(view))
        expect(Schema.decodeUnknownSync(AcfInterlinkView.Info)(encoded).peerTasks).toHaveLength(2)
        expect(Schema.decodeUnknownSync(OldInfo)(encoded).tasks).toEqual(view.tasks)
      }),
    ),
)

home(partial({ fact, validity: validityDouble(() => valid).read })).live(
  "K-T-STATUS-GRAMMAR, by state: links still starting refuse a remote read, saying nothing was read",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        yield* service.boot
        const a = yield* party(yield* location(dir), "principal")
        const refused = text(yield* call(a, "session_status", { mode: "active", service: A }))
        expect(refused).toContain("still starting")
        expect(refused).toContain("Nothing was read.")
      }),
    ),
)

enabled.live("K-T-STATUS-GRAMMAR, never joined: the guard refuses `service` in a status read before repair", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const a = yield* party(yield* location(dir), "principal")
      expect(yield* inputOf(a, "session_status")).toBe(AcfInterlinkPlugin.StatusInput)
      const refused = text(yield* call(a, "session_status", { mode: "active", service: A }))
      expect(refused).toContain("This service is not joined to other services")
      expect(refused).toContain("Nothing was read.")
    }),
  ),
)
