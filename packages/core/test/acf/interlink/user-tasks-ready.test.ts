// CP-ocp-121, code audit A1, S1 and S2: when the User Task table becomes ready, what a reader woken by the first
// changed event finds, and what a refused or repeated send leaves behind. Through the real graph; the cold cases use a
// file-backed database so a restart reads what the first service wrote.
import path from "path"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Agent } from "@opencode/core/agent"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { it } from "../../lib/effect"
import { call, enabled, graphAt, location, party, step, text, withDir, withSettings } from "./harness"
import { config, on, rows, tableExists, userTask } from "./user-tasks-harness"

const accepted = (result: Parameters<typeof text>[0]) => expect(text(result)).toStartWith("Accepted User Task ")
const changedEvent = (event: { readonly type: string }) => event.type === "interlink.user_tasks.changed"
/** A sender identity for the part's own send, which the tool would have frozen from the issuing step. */
const identity = (session: { readonly id: Session.ID; readonly projectID: Project.ID }) => ({
  sessionID: session.id,
  projectID: session.projectID,
  agentID: Agent.ID.make("principal"),
  profile: { state: "none" as const },
  served: { state: "unknown" as const },
  scope: "selection" as const,
})

describe("CP-ocp-121 audit A1: readiness before the changed event", () => {
  // A reader woken by the first changed event lists the task: the flag is set before the event is published. The
  // warm second send is the control. Publishing first (the audited order) shows the reader a disabled, empty list.
  enabled.live("the first changed event finds the task listed; a warm send is the control", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        const database = yield* Database.Service
        const principal = yield* party(yield* location(dir, config()), "principal")
        const seen: { persisted: number; enabled: boolean; listed: number }[] = []
        const off = yield* (yield* Bus.Service).listen((event) =>
          changedEvent(event)
            ? Effect.gen(function* () {
                const persisted = yield* rows(principal.session.id).pipe(
                  Effect.provideService(Database.Service, database),
                )
                const listed = yield* service.userTasks.list()
                seen.push({ persisted: persisted.length, enabled: listed.enabled, listed: listed.tasks.length })
              })
            : Effect.void,
        )
        yield* Effect.addFinalizer(() => off)
        expect(yield* service.userTasks.list()).toEqual({ enabled: false, tasks: [], recent: [] })
        accepted(yield* userTask(principal, "First"))
        accepted(yield* userTask(principal, "Warm"))
        expect(seen).toEqual([
          { persisted: 1, enabled: true, listed: 1 },
          { persisted: 2, enabled: true, listed: 2 },
        ])
      }),
    ),
  )

  // A Stop of the sender while the first event is being published: the handoff runs as the send's exit finalizer, so
  // it completes; the sender ends interrupted, and the committed task stays ready and listed. Setting the flag in an
  // interruptible step after publication (the audited order) leaves it unlisted until another send or a restart.
  enabled.live("a Stop during the first event's publication leaves the committed task ready and listed", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        const principal = yield* party(yield* location(dir, config()), "principal")
        const entered = yield* Deferred.make<boolean>()
        const release = yield* Deferred.make<void>()
        const off = yield* (yield* Bus.Service).listen((event) =>
          changedEvent(event)
            ? Effect.gen(function* () {
                yield* Deferred.succeed(entered, (yield* service.userTasks.list()).enabled)
                yield* Deferred.await(release)
              })
            : Effect.void,
        )
        yield* Effect.addFinalizer(() => off)
        const running = yield* userTask(principal, "Interrupted after commit").pipe(Effect.forkChild)
        expect(yield* Deferred.await(entered)).toBe(true)
        const stopping = yield* Fiber.interrupt(running).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(stopping)
        expect(Exit.hasInterrupts(yield* Fiber.await(running))).toBe(true)
        expect(yield* rows(principal.session.id)).toHaveLength(1)
        expect(service.userTasks.ready()).toBe(true)
        expect((yield* service.userTasks.list()).tasks).toHaveLength(1)
      }),
    ),
  )

  // The converse: a first send refused at the cap, or whose message is gone, inserts nothing and rolls its table back.
  // A restart over the same file offers nothing. Committing the refusal (the audited behaviour) leaves an empty table
  // that the restart reads as ready.
  for (const refused of ["per-turn", "gone"] as const)
    it.live(`a cold ${refused} refusal leaves no table; a restart offers nothing`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const file = path.join(dir, "ready.db")
          const project = path.join(dir, "project")
          yield* Effect.promise(() => Bun.write(path.join(project, ".keep"), ""))
          const first = yield* Effect.gen(function* () {
            const service = yield* AcfInterlink.Service
            const where = yield* location(project, config({ interlink: { ...on, per_turn: 1 } }))
            const principal = yield* party(where, "principal")
            if (refused === "per-turn") {
              const peer = yield* party(where, "principal")
              expect(
                text(yield* call(principal, "interlink", { kind: "task", sessionID: peer.session.id, prompt: "Fill" })),
              ).toStartWith("Accepted task ")
              expect(text(yield* userTask(principal, "At the cap"))).toBe(InterlinkText.refusal.perTurn(1))
            }
            // The tool cannot name a missing message (its sender check reads the issuing step), so the part is called
            // directly, as the tool calls it once the message has been removed after that check.
            if (refused === "gone")
              expect(
                yield* service.userTasks.send({
                  ref: { sessionID: principal.session.id, messageID: SessionMessage.ID.create(), callID: "call_gone" },
                  identity: identity(principal.session),
                  subject: "No message",
                  perTurn: 3,
                }),
              ).toEqual({ type: "gone" })
            expect(yield* service.userTasks.list()).toEqual({ enabled: false, tasks: [], recent: [] })
            return yield* tableExists("_acf_user_task")
          }).pipe(Effect.scoped, Effect.provide(graphAt(file)))
          const later = yield* AcfInterlink.Service.use((service) => service.userTasks.list()).pipe(
            Effect.scoped,
            Effect.provide(graphAt(file)),
          )
          expect({ table: first, ...later }).toEqual({ table: false, enabled: false, tasks: [], recent: [] })
        }),
      ),
    )
})

// S2: a repeat of a committed call answers with its receipt, even at the cap. The first send is held after its commit
// and before readiness, where the plugin's own replay read cannot see it, so the repeat reaches the send's transaction.
// Refusing at the cap before looking up the call (the audited order) returns the cap refusal. The distinct-call
// control is test 18's cold cap (`user-tasks-cap.test.ts`).
const reached = Deferred.makeUnsafe<void>()
const releaseCommit = Deferred.makeUnsafe<void>()
const holdCommit = withSettings({
  userTaskHooks: {
    committed: () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(releaseCommit))),
  },
})

describe("CP-ocp-121 audit S2: a repeated call at the cap", () => {
  holdCommit.live("a repeat of a committed call at the cap returns its receipt, not a refusal", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const principal = yield* party(yield* location(dir, config({ interlink: { ...on, per_turn: 1 } })), "principal")
        const messageID = yield* step(principal.session.id, principal.agent)
        const repeat = { messageID, id: "call_same" }
        const running = yield* userTask(principal, "only once", {}, repeat).pipe(Effect.forkChild)
        yield* Deferred.await(reached)
        const early = yield* userTask(principal, "only once", {}, repeat)
        yield* Deferred.succeed(releaseCommit, undefined)
        const first = yield* Fiber.join(running)
        accepted(first)
        expect(text(early)).toBe(text(first))
        expect(text(yield* userTask(principal, "only once", {}, repeat))).toBe(text(first))
        expect((yield* rows(principal.session.id)).map((row) => row.sender_call)).toEqual([repeat.id])
      }),
    ),
  )
})

// S1: what the comments claim about the transaction helper. While another transaction holds this process's only
// connection, an interrupted send waits for it to be released before it ends; it still writes nothing. (A wait on
// another connection's lock ends promptly: test 16's lock-wait case in `user-tasks-cap.test.ts`.)
describe("CP-ocp-121 audit S1: an interrupt while this process's connection is held", () => {
  enabled.live("an interrupted send waits out the held connection, then ends with nothing written", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        const database = yield* Database.Service
        const principal = yield* party(yield* location(dir, config()), "principal")
        const messageID = yield* step(principal.session.id, principal.agent)
        const holding = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const entered = yield* Deferred.make<void>()
        const incumbent = yield* database.db
          .transaction(() => Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))), {
            behavior: "immediate",
          })
          .pipe(Effect.forkChild)
        yield* Deferred.await(holding)
        const contender = yield* Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(
            service.userTasks.send({
              ref: { sessionID: principal.session.id, messageID, callID: "call_permit" },
              identity: identity(principal.session),
              subject: "not written",
              perTurn: 3,
            }),
          ),
          Effect.forkChild,
        )
        yield* Deferred.await(entered)
        yield* Effect.yieldNow
        const stopping = yield* Fiber.interrupt(contender).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.sleep("30 millis")
        expect(stopping.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(incumbent)
        yield* Fiber.join(stopping)
        expect(Exit.hasInterrupts(yield* Fiber.await(contender))).toBe(true)
        expect(yield* tableExists("_acf_user_task")).toBe(false)
        expect(service.userTasks.ready()).toBe(false)
      }),
    ),
  )
})
