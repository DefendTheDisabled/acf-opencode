// ACF: CP-ocp-113 (K 2.8.2, K-FI-RK2c; C12). A step of peer resume that fails, after K's branch, takes the links off
// for the rest of this boot with a safe cause, in Interlink's own `afterRecovery`; a restart retries. Native recovery
// is never cut short, and the parent's own interruption still stops both halves, leaving the links as they were.
// Failure points before and after N's dispatch opens; the own view reads `links-off` with the cause, never an endless
// "starting". Synthetic IDs only.
import { expect } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import type { KCut, NetworkInput, PeerHandlers } from "@opencode/core/acf/interlink/contract"
import type { DispatchOpenResult, LocalPeerEvent } from "@opencode/core/acf/interlink/network/contract"
import { InterlinkPeerTables } from "@opencode/core/acf/interlink/peer/tables"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Database } from "@opencode/core/database/database"
import { Instance } from "@opencode/core/instance/service"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { testEffect } from "../../../lib/effect"
import { call, execution, location, nodeList, party, replacements, text, withDir } from "../harness"
import { CONTEXT, OWN, partial, valid, validityDouble } from "./harness"
import { links } from "./h/verdicts"

const active = {
  type: "active",
  own: {
    serviceID: OWN.serviceID,
    hostID: OWN.hostID,
    homeGrantID: "grant-fixture",
    context: CONTEXT,
    admission: "admission-own-fixture",
    profile: "local-1a-v1",
  },
} as NetworkInput["fact"]

/** N's local surface as these tests drive it: the dispatch opens (after K's publish) and stays open. */
const surface = () => {
  const log = { asked: 0, handlers: undefined as PeerHandlers | undefined }
  return {
    log,
    network: partial({
      fact: active,
      validity: validityDouble(() => valid).read,
      ownServiceID: () => OWN.serviceID,
      registerHandlers: (handlers: PeerHandlers) => {
        log.handlers = handlers
        return () => {}
      },
      subscribe: (_next: (event: LocalPeerEvent) => void) => () => {},
      openDispatch: (publish: () => Effect.Effect<void>) =>
        Effect.gen(function* () {
          log.asked++
          yield* publish()
          return { type: "open" } satisfies DispatchOpenResult as DispatchOpenResult
        }),
      dispatchState: () => ({ type: "open" }) as const,
    }),
  }
}

/** One home per test, with K's cut at the failure point named; the cut's behaviour is the test's to set. */
const homeAt = (point: KCut, act: { current: () => Effect.Effect<void> }) => {
  const n = surface()
  const effect = testEffect(
    AppNodeBuilder.build(LayerNode.group([...nodeList, SessionStore.node, SessionInbox.node, Instance.node]), [
      ...replacements({
        enabled: true,
        network: n.network,
        test: { cut: (name) => (name === point ? Effect.suspend(act.current) : Effect.void) },
      }),
    ]),
  )
  return { effect, log: n.log }
}

const fails = () => Effect.die(new Error("the peer resume step failed (fixture)"))

/** Native's table and an after-step wake to run (a recipient this boot admitted), then boot and the own view. */
const run = (dir: string) =>
  Effect.gen(function* () {
    const where = yield* location(dir)
    const a = yield* party(where, "principal")
    const b = yield* party(where, "principal")
    yield* call(a, "interlink", { kind: "message", sessionID: b.session.id, prompt: "make the table" })
    const service = yield* AcfInterlink.Service
    const result = yield* service.boot
    execution.wakes.length = 0
    const exit = yield* service
      .afterRecovery({ complete: result.complete, wakes: new Set([...result.wakes, b.session.id]) })
      .pipe(Effect.exit)
    return {
      exit,
      woke: execution.wakes.filter((id) => id === b.session.id).length,
      state: yield* service.peerState,
      own: text(yield* call(a, "session_status", {})),
      service,
    }
  })

const RESUME_FAILED = { type: "links-off", cause: InterlinkText.peer.resumeFailed } as const

const before = { current: fails }
const beforeGate = homeAt("k.resume.before-gate", before)
beforeGate.effect.live(
  "K-FI-RK2c, a resume step (pair, before N's dispatch opens): a failure at `k.resume.before-gate` takes the links off with the safe cause; native's wake runs; N's dispatch is never asked",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const seen = yield* run(dir)
        expect(Exit.isSuccess(seen.exit)).toBe(true)
        expect(seen.woke).toBe(1)
        expect([seen.state.readiness, seen.state.unavailable?.observation]).toEqual([
          "links-off",
          InterlinkText.peer.resumeFailed,
        ])
        expect(links(seen.own)).toMatchObject(RESUME_FAILED)
        expect(beforeGate.log.asked).toBe(0)
      }),
    ),
)

const after = { current: fails }
const afterOpen = homeAt("k.open.before-cut", after)
afterOpen.effect.live(
  "K-FI-RK2c, a resume step (pair, after N's dispatch opened): a failure at `k.open.before-cut` takes the links off with the safe cause; N's dispatch stays open, and an inbound item through the registered handler is deferred with nothing written",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const seen = yield* run(dir)
        expect(Exit.isSuccess(seen.exit)).toBe(true)
        expect(seen.woke).toBe(1)
        expect([seen.state.readiness, seen.state.unavailable?.observation]).toEqual([
          "links-off",
          InterlinkText.peer.resumeFailed,
        ])
        expect(links(seen.own)).toMatchObject(RESUME_FAILED)
        expect(afterOpen.log.asked).toBe(1)
        // As at today's completion-cut refusal: K answers N's handler `deferred` before reading the item.
        const answer = yield* afterOpen.log.handlers!.receive({} as never, {} as never, {} as never)
        expect(answer).toMatchObject({ type: "deferred", observation: InterlinkText.peer.starting })
        const db = (yield* Database.Service).db
        expect(yield* db.select().from(InterlinkPeerTables.ReceiptTable).all().pipe(Effect.orDie)).toEqual([])
      }),
    ),
)

const control = { current: () => Effect.void }
const linkedHome = homeAt("k.resume.before-gate", control)
linkedHome.effect.live(
  "K-FI-RK2c control: with no failure the same home is `linked`, and its own view never shows the resume failure",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const seen = yield* run(dir)
        expect(seen.state.readiness).toBe("linked")
        expect(seen.state.unavailable).toBeUndefined()
        expect(seen.own).not.toContain(InterlinkText.peer.resumeFailed)
      }),
    ),
)

const held = { current: () => Effect.void }
const heldHome = homeAt("k.resume.before-gate", held)
heldHome.effect.live(
  "C12: the parent's own interruption while peer resume is held stops both halves and is not taken for a resume failure: the links stay as they were",
  () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        yield* call(a, "interlink", { kind: "message", sessionID: b.session.id, prompt: "make the table" })
        const reached = yield* Deferred.make<void>()
        // Held long enough to interrupt; bounded, so a join the interruption cannot stop ends and is seen, not hung.
        held.current = () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.sleep("3 seconds")))
        const service = yield* AcfInterlink.Service
        const result = yield* service.boot
        const fiber = yield* service.afterRecovery(result).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(reached)
        const exit = yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
        expect(Exit.hasInterrupts(exit)).toBe(true)
        const state = yield* service.peerState
        expect([state.readiness, state.unavailable]).toEqual(["classified", undefined])
      }),
    ),
)
