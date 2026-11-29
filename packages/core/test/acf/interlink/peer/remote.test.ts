// ACF: CP-ocp-113 slice 7 (a) (CP 2.2, 2.15, 8.10 C-1; K 3.1; the lead's decision on revision 8.5). The `interlink`
// tool's remote schema, fixed per boot by whether the enrolment fact is present; K's input guard before repair on a
// home that declares none; the executor's refusal by K's state before anything is counted or written; what `service`
// names (a label through N's `resolve` only, a `srv_` ID, a reference); and new reach to another service through the
// real tool path. One discriminating pair per condition, with mutants where it is subtle. Synthetic IDs only.
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { AcfInterlinkPlugin } from "@opencode/core/acf/interlink/plugin"
import type { EnrollmentFact, Item } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { Database } from "@opencode/core/database/database"
import { InterlinkPeerGuard } from "@opencode/core/acf/interlink/peer/guard"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { allow, call, configuration, enabled, location, party, text, withDir } from "../harness"
import { rows } from "../user-tasks-harness"
import { partial, valid, validityDouble } from "./harness"
import { A, B, CONTEXT, HOST, fact } from "./receive.fixtures"
import {
  OTHER,
  REMOTE,
  doubles,
  home,
  inputOf,
  linkedUp,
  nativeRows,
  outbox,
  outboxExists,
  reference,
} from "./remote.fixtures"

describe("K's input guard reads route-bearing fields only (V5-M1)", () => {
  test("intent pair: an own `service`, a reference in a routed field; prose and a bare ID are none", () => {
    const carried = InterlinkPeerGuard.carried
    expect(carried("interlink", { service: "laptop:daily", sessionID: REMOTE }).type).toBe("intent")
    expect(carried("interlink", { sessionID: reference(A, REMOTE) }).type).toBe("intent")
    expect(carried("interlink", JSON.stringify({ cancel: reference(A, REMOTE) })).type).toBe("intent")
    expect(carried("session_status", { sessionIDs: JSON.stringify([REMOTE, reference(A, REMOTE)]) }).type).toBe(
      "intent",
    )
    expect(carried("session_status", { return: true, task: "msg_x" }).type).toBe("intent")
    // Confusable: the same reference quoted in a prompt, and a bare session ID, carry nothing.
    expect(carried("interlink", { sessionID: REMOTE, prompt: `see ${reference(A, REMOTE)}` }).type).toBe("none")
    expect(carried("session_status", { sessionIDs: [REMOTE], project: reference(A) }).type).toBe("none")
  })
  test("malformed explicit selectors are refused, never read as absent", () => {
    const carried = InterlinkPeerGuard.carried
    expect(carried("interlink", { service: "" }).type).toBe("malformed")
    expect(carried("interlink", { service: 7 }).type).toBe("malformed")
    expect(carried("interlink", { sessionID: "interlink://nothing-here" }).type).toBe("malformed")
    expect(carried("session_status", { return: "yes" }).type).toBe("malformed")
    // A string with no remote syntax is left to native normalization (V6-L1).
    expect(carried("session_status", { sessionIDs: "not json" }).type).toBe("none")
  })
})

const present = (value: EnrollmentFact) => home(partial({ fact: value }))
const unavailable: EnrollmentFact = {
  type: "unavailable",
  failure: { cause: "vault", observation: "the host store could not be read (fixture)", since: 0 },
}
const retired = { type: "retired", own: fact.own, endRecordID: "record-fixture", revokedAt: 0 } as EnrollmentFact

for (const [name, value] of [
  ["active", fact as EnrollmentFact],
  ["unavailable", unavailable],
  ["retired", retired],
] as const)
  present(value).live(`K-T-REGISTRY (C-1): a home whose fact is ${name} declares the remote fields`, () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const a = yield* party(yield* location(dir), "principal")
        expect(yield* inputOf(a)).toBe(AcfInterlinkPlugin.RemoteInput)
      }),
    ),
  )

enabled.live("K-T-REGISTRY (C-1) control: a never-joined home registers today's input object", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const a = yield* party(yield* location(dir), "principal")
      expect(yield* inputOf(a)).toBe(AcfInterlinkPlugin.Input)
    }),
  ),
)

enabled.live(
  "K-T-REGISTRY (C-1): a database-only copy (K's tables, fact absent) answers as never-joined; K-T-PREDECODE: the guard refuses before repair, object and string input",
  () =>
    withDir((earlier) =>
      withDir((dir) =>
        Effect.gen(function* () {
          // Native's table from an ordinary local message, then K's tables beside it: a database copied from a home
          // that once joined, under a fact that is absent.
          const first = yield* location(earlier)
          const x = yield* party(first, "principal")
          const y = yield* party(first, "principal")
          yield* call(x, "interlink", { kind: "message", sessionID: y.session.id, prompt: "make the table" })
          const db = (yield* Database.Service).db
          yield* InterlinkPeerTables.baseStep(db)
          yield* InterlinkPeerTables.peerTables(db)
          const service = yield* AcfInterlink.Service
          yield* service.afterRecovery(yield* service.boot)
          // K found its footprint and runs, links off; the schema follows the fact alone, also for a Location built
          // after K left `off` (a mutant keyed on K's tables or state registers the remote fields here).
          expect((yield* service.peerState).readiness).toBe("links-off")
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          expect(yield* inputOf(a)).toBe(AcfInterlinkPlugin.Input)
          // Repair would strip the undeclared `service` and the message would go to b here: the guard refuses first.
          const refused = text(
            yield* call(a, "interlink", {
              kind: "message",
              sessionID: b.session.id,
              service: "laptop:daily",
              prompt: "x",
            }),
          )
          expect(refused).toContain("This service is not joined to other services")
          expect(refused).toContain("call again without `service`, naming the session by its own ID")
          const asString = text(
            yield* call(
              a,
              "interlink",
              JSON.stringify({
                kind: "message",
                sessionID: b.session.id,
                service: "laptop:daily",
                prompt: "x",
              }) as never,
            ),
          )
          expect(asString).toContain("This service is not joined to other services")
          expect(yield* nativeRows).toBe(1)
          // Control: without `service` the same call is an ordinary local message.
          const local = text(yield* call(a, "interlink", { kind: "message", sessionID: b.session.id, prompt: "x" }))
          expect(local).not.toContain("not joined")
          expect(yield* nativeRows).toBe(2)
        }),
      ),
    ),
)

const starting = home(partial({ fact, validity: validityDouble(() => valid).read }))
starting.live(
  "C-1 executor pair (refused side): links still starting, a call with `service` is refused before `counted`; nothing is written",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        yield* service.boot
        const a = yield* party(yield* location(dir), "principal")
        const refused = text(
          yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "make the table" }),
        )
        expect(refused).toContain("This service's links to other services are still starting")
        expect(refused).toContain("To reach a session on this service, call again without `service`.")
        expect(yield* outbox).toHaveLength(0)
        expect(yield* nativeRows).toBe(0)
      }),
    ),
)

present(unavailable).live("C-1 executor: an unavailable fact refuses with N's cause, never as not joined", () =>
  withDir((dir) =>
    Effect.gen(function* () {
      const service = yield* AcfInterlink.Service
      yield* service.afterRecovery(yield* service.boot)
      const a = yield* party(yield* location(dir), "principal")
      const refused = text(yield* call(a, "interlink", { kind: "message", sessionID: REMOTE, service: A, prompt: "x" }))
      expect(refused).toContain("are off since")
      expect(refused).toContain("the host store could not be read (fixture)")
      expect(refused).not.toContain("not joined")
      // Refused before `counted` and before any write (C-1 condition 1); with no footprint K made no table at all (M2).
      expect(yield* outboxExists).toBe(false)
      expect(yield* nativeRows).toBe(0)
    }),
  ),
)

home(partial({ fact: retired, validity: validityDouble(() => valid).read })).live(
  "C-1 executor: a retired home refuses with its retirement",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        yield* service.afterRecovery(yield* service.boot)
        expect((yield* service.peerState).readiness).toBe("retired")
        const a = yield* party(yield* location(dir), "principal")
        const refused = text(
          yield* call(a, "interlink", { kind: "message", sessionID: REMOTE, service: A, prompt: "x" }),
        )
        expect(refused).toContain("This service has left its links to other services (retired at")
        // Refused before `counted` and before any write (C-1 condition 1).
        expect(yield* outbox).toHaveLength(0)
        expect(yield* nativeRows).toBe(0)
      }),
    ),
)

// C-1 condition 1, the count (the co-owner's C29 AMEND 1): the per-turn count is read from what a turn has written
// (`gates.ts` `turnOf`), so a refused call that wrote nothing consumes nothing either way. What discriminates the
// state check's place is the order once the budget is spent: refused before `counted`, a carried call still gets
// K's state; after it, the budget's refusal.
const budget = { ...configuration, interlink: { enabled: true, per_turn: 1 } }
const carriedStart = { kind: "task", target_project: "fixture", agent: "principal", service: A, prompt: "start one" }
starting.live(
  "C-1 condition 1 pair: a refused carried call is counted nowhere, and K's state refusal comes before the per-turn budget",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        yield* service.boot
        const where = yield* location(dir, budget)
        const b = yield* party(where, "principal")
        const local = { kind: "message", sessionID: b.session.id, prompt: "x" }
        // Refused first: the turn's one local send still goes through.
        const a = yield* party(where, "principal")
        expect(text(yield* call(a, "interlink", carriedStart))).toContain("still starting")
        expect(text(yield* call(a, "interlink", local))).not.toContain("per_turn")
        expect(yield* nativeRows).toBe(1)
        // Control: the budget is one send (the second local send is refused per turn) ...
        const c = yield* party(where, "principal")
        expect(text(yield* call(c, "interlink", local))).not.toContain("per_turn")
        expect(text(yield* call(c, "interlink", local))).toContain("per_turn")
        // ... and with it spent, a carried call is still refused by K's state, never by the budget.
        const after = text(yield* call(c, "interlink", carriedStart))
        expect(after).toContain("still starting")
        expect(after).not.toContain("per_turn")
        expect(yield* outbox).toHaveLength(0)
        expect(yield* nativeRows).toBe(2)
      }),
    ),
)

// C29's real invocation boundary on a never-joined home (V6-G1's 1a remainder): the guard runs in `beforeExecute`,
// before the definition lookup (`core/tool.ts:324-335`) and before the input is decoded.
enabled.live(
  "C29 boundary: a project whose switch is off (no `interlink` definition at all) and an input that would not decode are refused by the guard",
  () =>
    withDir((off) =>
      withDir((dir) =>
        Effect.gen(function* () {
          // The switch off: no definition is registered, and the guard's wording names the switch.
          const x = yield* party(yield* location(off, { ...configuration, interlink: { enabled: false } }), "principal")
          expect(yield* inputOf(x)).toBeUndefined()
          const refused = text(
            yield* call(x, "interlink", { kind: "message", sessionID: REMOTE, service: "laptop:daily", prompt: "x" }),
          )
          expect(refused).toBe(InterlinkText.peer.guard.off(false))
          // Control: the same call without `service` reaches the lookup and finds no tool.
          expect(text(yield* call(x, "interlink", { kind: "message", sessionID: REMOTE, prompt: "x" }))).toContain(
            "No tool named",
          )
          // An input that would fail decoding: the carried `service` is refused before decode, never as a decode error.
          const where = yield* location(dir)
          const a = yield* party(where, "principal")
          const b = yield* party(where, "principal")
          const bad = { kind: "message", sessionID: b.session.id, service: "laptop:daily", prompt: 7 }
          expect(text(yield* call(a, "interlink", bad))).toContain("This service is not joined to other services")
          // Control: without `service`, the same input is the decoder's error, not the guard's.
          const { service: _service, ...unrouted } = bad
          const decoded = text(yield* call(a, "interlink", unrouted))
          expect(decoded).toContain('Invalid arguments for tool "interlink"')
          expect(decoded).toContain("prompt")
          expect(decoded).not.toContain("not joined")
          expect(yield* nativeRows).toBe(0)
        }),
      ),
    ),
)

const linked = doubles({ "workstation:daily": [A], twin: [A, OTHER] })
home(linked.network).live(
  "C-1 executor pair (linked side) and new reach: a task to a session on another service is looked up once, authorized, written and attempted inline",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        expect(yield* linkedUp).toBe("linked")
        const a = yield* party(yield* location(dir), "principal")
        const sent = text(
          yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "make the table" }),
        )
        expect(sent).toContain("Not delivered yet")
        const rows = yield* outbox
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
          kind: "task",
          peer_service: A,
          peer_session: REMOTE,
          peer_host: HOST,
          context: CONTEXT,
          resources: ["principal"],
        })
        expect(linked.log.delivered).toHaveLength(1)
        expect(linked.log.delivered[0]!.kind).toBe("task")
        // A second send to the same session uses A's cache: no second lookup; `srv_` and references bypass resolve.
        yield* call(a, "interlink", { kind: "message", sessionID: reference(A, REMOTE), prompt: "and then" })
        expect(linked.log.lookups).toBe(1)
        expect(linked.log.resolved).toEqual([])
        expect(yield* outbox).toHaveLength(2)
        expect(yield* nativeRows).toBe(0)
      }),
    ),
)

const denied = doubles({}, "guarded")
home(denied.network).live(
  "new reach pair (denied side): the sender's rule over the descriptor B named refuses; nothing is written or sent",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* linkedUp
        const where = yield* location(dir, {
          ...configuration,
          agents: {
            ...configuration.agents,
            principal: {
              ...configuration.agents.principal,
              permissions: [...allow, { action: "interlink", resource: "guarded", effect: "deny" }],
            },
          },
        })
        const a = yield* party(where, "principal")
        const refused = text(yield* call(a, "interlink", { kind: "task", sessionID: REMOTE, service: A, prompt: "x" }))
        expect(refused).toBe(`Permission denied: you may not contact ${REMOTE} on ${reference(A, REMOTE)}.`)
        expect(yield* outbox).toHaveLength(0)
        expect(denied.log.delivered).toHaveLength(0)
      }),
    ),
)

const resolving = doubles({ "workstation:daily": [A], twin: [A, OTHER] })
home(resolving.network).live(
  "revision 8.5 (the lead's tests): zero and several matches refuse and never guess; N's normalization decides; the result names what the label resolved to",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* linkedUp
        const a = yield* party(yield* location(dir), "principal")
        const none = text(yield* call(a, "interlink", { sessionID: REMOTE, service: "nobody:here", prompt: "x" }))
        expect(none).toContain('No service named "nobody:here" is known here')
        expect(none).toContain('mode "peers"')
        const two = text(yield* call(a, "interlink", { sessionID: REMOTE, service: "twin", prompt: "x" }))
        expect(two).toContain('"twin" names 2 services here')
        expect(two).toContain(reference(A))
        expect(two).toContain(reference(OTHER))
        expect(yield* outbox).toHaveLength(0)
        // Confusable: matches only after N's own normalization; K passes the label as given.
        const sent = text(
          yield* call(a, "interlink", { sessionID: REMOTE, service: " Workstation:Daily ", prompt: "x" }),
        )
        expect(resolving.log.resolved).toContain(" Workstation:Daily ")
        expect(sent).toContain(`Workstation:Daily is ${reference(A, REMOTE)}.`)
        const rows = yield* outbox
        expect(rows).toHaveLength(1)
        expect(rows[0]!.peer_service).toBe(A)
      }),
    ),
)

const routed = doubles()
home(routed.network).live(
  "a start on another service, this service named as `service`, and a task-routed send with `service`",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        yield* linkedUp
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        // A start names B's project and agent; it counts per turn only and has no session there yet.
        yield* call(a, "interlink", {
          kind: "task",
          target_project: "fixture",
          agent: "principal",
          service: A,
          prompt: "start there",
        })
        const [start] = yield* outbox
        expect(start).toMatchObject({ kind: "start", peer_service: A, peer_session: null, resources: ["principal"] })
        const item = routed.log.delivered[0] as Extract<Item, { kind: "start" }>
        expect(item.payload.targetProject).toEqual({ kind: "name", value: "fixture" })
        // This service, however it is named, is the local path.
        const local = text(
          yield* call(a, "interlink", { kind: "message", sessionID: b.session.id, service: B, prompt: "here" }),
        )
        expect(local).not.toContain("another service")
        expect(yield* nativeRows).toBe(1)
        expect(yield* outbox).toHaveLength(1)
        // A message citing a task goes to its task's other party: `service` is refused, never used to route it.
        const cited = text(
          yield* call(a, "interlink", { kind: "message", task: start!.id, service: A, prompt: "about it" }),
        )
        expect(cited).toContain("leave out `service`")
        expect(yield* outbox).toHaveLength(1)
      }),
    ),
)

// CP-ocp-113 with CP-ocp-121 (the acf.1 merge): where the enrolment fact is present and User Tasks are on, the tool
// declares both added fields, so repair keeps each. A User Task goes to the user, so `service` is refused with the
// other session fields; the same User Task without it is sent, and neither writes to K's outbox.
const both = doubles({ "workstation:daily": [A] })
home(both.network).live(
  "K-T-USERREMOTE: with the fact present and User Tasks on the tool takes every User Task field and `service`; a User Task refuses `service` with its own fields' text before K links and after, a cancel naming `user` keeps K's rules, and the same User Task without `service` is sent",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        // The object both switches register: every field of `UserInput` (CP-ocp-123's `async` and `questions` among
        // them), in its order, then `service`, so a field added to `UserInput` cannot be dropped here.
        expect(Object.keys(AcfInterlinkPlugin.RemoteUserInput.fields)).toEqual([
          ...Object.keys(AcfInterlinkPlugin.UserInput.fields),
          "service",
        ])
        const where = yield* location(dir, { ...configuration, interlink: { enabled: true, user_tasks: true } })
        const a = yield* party(where, "principal")
        expect(yield* inputOf(a)).toBe(AcfInterlinkPlugin.RemoteUserInput)
        const task = { kind: "task", user: true, prompt: "decide the name", description: "the name" }
        // Not yet linked (K has not booted): a User Task naming `service` gets its own fields' refusal, not K's
        // state, and nothing is written.
        const service = yield* AcfInterlink.Service
        const state = yield* service.remoteState
        expect(state).toBeDefined()
        const early = text(yield* call(a, "interlink", { ...task, service: A }))
        expect(early).toBe(InterlinkText.refusal.userFields(["service"]))
        expect(yield* rows()).toHaveLength(0)
        // A cancel ignores `user`, so one naming `service` keeps K's address rules: refused with K's state.
        const cancel = text(yield* call(a, "interlink", { cancel: "msg_fixture_nothere", user: true, service: A }))
        expect(cancel).toBe(InterlinkText.peer.unready(state!, false))
        expect(yield* linkedUp).toBe("linked")
        const refused = text(yield* call(a, "interlink", { ...task, service: A }))
        expect(refused).toBe(InterlinkText.refusal.userFields(["service"]))
        expect(yield* rows()).toHaveLength(0)
        const sent = text(yield* call(a, "interlink", task))
        const listed = yield* rows()
        expect(listed).toHaveLength(1)
        expect(sent).toBe(InterlinkText.receipt.userTask(listed[0]!.id))
        expect(yield* outbox).toHaveLength(0)
        expect(both.log.delivered).toHaveLength(0)
      }),
    ),
)
