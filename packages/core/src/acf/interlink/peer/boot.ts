export * as InterlinkPeerBoot from "./boot.js"

import { and, eq, inArray, isNull, or } from "drizzle-orm"
import { Effect, Scope } from "effect"
import type { PeerSetupFailure } from "../network/contract.js"
import type { PeerHandlers, SessionID } from "../contract.js"
import type { InterlinkBase } from "../base.js"
import type { InterlinkPeerDispatch } from "./dispatch.js"
import type { InterlinkPeerLife } from "./life.js"
import type { InterlinkPeerReconcile } from "./reconcile.js"
import { InterlinkPeerScope } from "./scope.js"
import { InterlinkPeerTables } from "./tables.js"
import type { InterlinkPeerWorker } from "./worker.js"

// ACF: CP-ocp-113 (K 2.8.1-2.8.2a, 3.8; slice 6). K's half of startup. `classify` is the boot branch's private repair
// after storage: claims found at restart, the copy rule, a retired home's own ends, the sweep of every ended scope,
// and the owners whose deletion K missed, then `classified`. `resume` is peer resume, beside native recovery: the
// worker for local safety work, then N's dispatch, `linked` only at the completion cut, `links-off` otherwise.

const Scopes = InterlinkPeerTables.ScopeTable
const Out = InterlinkPeerTables.OutboxTable

export const make = (
  base: InterlinkBase.Part,
  dispatch: Pick<InterlinkPeerDispatch.Part, "recover">,
  life: Pick<InterlinkPeerLife.Part, "end" | "sweep">,
  worker: Pick<InterlinkPeerWorker.Part, "start">,
  reconcile: Pick<InterlinkPeerReconcile.Part, "resume">,
  handlers: PeerHandlers,
) =>
  Effect.gen(function* () {
    const db = base.db
    const peer = base.peer
    const now = base.now

    /**
     * The prepass (K 2.8.2): claims found in flight become uncertain, with their saved withdrawals carried out. Then
     * per scope not yet ended: one this home began under another ServiceID was inherited by a copy, and ends with
     * cause `copy`, nothing sent (K 3.8; N's null never triggers it); on a retired home, a scope under the revoked
     * admission ends from N's fact, with no N read; on an active home, every scope is unverified until the worker's
     * reread samples it, so nothing waiting on it is admitted or prepared before that read (K 2.8.0).
     */
    const prepass = Effect.gen(function* () {
      yield* dispatch.recover()
      const self = peer.network?.ownServiceID?.() ?? null
      const fact = peer.fact
      const scopes = yield* db.select().from(Scopes).all().pipe(Effect.orDie)
      for (const scope of scopes) {
        if (scope.state === "ended") continue
        if (self !== null && scope.own_service !== null && scope.own_service !== self)
          yield* life.end(scope.peer_service, scope.context, "copy", {
            what: "copy",
            from: scope.own_service,
            to: self,
          })
        else if (fact.type === "retired" && scope.own_admission === fact.own.admission)
          yield* life.end(scope.peer_service, scope.context, "other", {
            what: "retired",
            endRecordID: fact.endRecordID,
            revokedAt: fact.revokedAt,
          })
        else if (fact.type === "active")
          peer.rereads.add(InterlinkPeerScope.scopeKey(scope.peer_service, scope.context))
      }
    })

    /** The sweep of every scope that ended and is not yet swept, an earlier boot's included (K 3.8). */
    const sweepEnded = Effect.gen(function* () {
      const ended = yield* db
        .select({ service: Scopes.peer_service, context: Scopes.context })
        .from(Scopes)
        .where(and(eq(Scopes.state, "ended"), or(isNull(Scopes.swept), eq(Scopes.swept, false))))
        .all()
        .pipe(Effect.orDie)
      for (const scope of ended) yield* life.sweep(scope.service, scope.context)
    })

    /**
     * The owner repair (K 2.8.4): an owner whose session is gone while its items may still go out, missed by a
     * deletion that came while K was down. It joins the deletion handoff, which the worker drains from `classified`.
     */
    const ownerRepair = Effect.gen(function* () {
      const owners = yield* db
        .selectDistinct({ session: Out.local_session })
        .from(Out)
        .where(
          and(
            inArray(Out.kind, ["task", "start", "message"]),
            or(
              inArray(Out.delivery, ["owed", "uncertain"]),
              and(inArray(Out.kind, ["task", "start"]), eq(Out.task_state, "open")),
            ),
          ),
        )
        .all()
        .pipe(Effect.orDie)
      for (const owner of owners)
        if (owner.session !== null && (yield* base.store.get(owner.session as SessionID)) === undefined)
          peer.owners.add(owner.session)
    })

    /** The branch's repair after storage, then `classified`; on a rerun, whatever is done is skipped. */
    const classify = Effect.gen(function* () {
      if (peer.readiness !== "stored") return
      yield* prepass
      yield* sweepEnded
      yield* InterlinkPeerScope.cut(peer, "k.branch.after-prepass")
      yield* ownerRepair
      yield* InterlinkPeerScope.cut(peer, "k.branch.after-owner-repair")
      yield* InterlinkPeerScope.advance(peer, "classified")
    })

    /** K's `publish`, called by N once inside its opening (K 2.8.2): `publishing`, nothing else under C-1 in 1a. */
    const publish = () =>
      Effect.gen(function* () {
        yield* InterlinkPeerScope.advance(peer, "publishing")
        yield* InterlinkPeerScope.cut(peer, "k.publish.after-state")
      })

    /** K's readiness as it stands now; a function, so a check after N's opening is never narrowed from before it. */
    const readiness = (): InterlinkPeerScope.Readiness => peer.readiness

    const failure = (observation: string): Effect.Effect<PeerSetupFailure> =>
      Effect.map(now, (since): PeerSetupFailure => ({ cause: "not-active", observation, since }))

    /**
     * Peer resume (K 2.8.2), once K is `classified`: the worker starts for local safety work in every state. A
     * retired home is `retired`. Otherwise, with N's `active` fact and the whole surface that comes with it (E2 S3):
     * N's events, K's handlers, the rounds due at resume, then N's dispatch with K's `publish`; `linked` only at the
     * completion cut (still `publishing`, no fatal event latched, N's dispatch open), `links-off` with the first cause
     * otherwise.
     */
    const resume = Effect.gen(function* () {
      if (peer.readiness !== "classified") return
      yield* worker.start
      if (peer.fact.type === "retired") return yield* InterlinkPeerScope.advance(peer, "retired")
      const n = InterlinkPeerScope.surface(peer)
      if (n === undefined) {
        const down =
          peer.unavailable ?? (yield* failure("this service holds cross-service records but has no current enrolment"))
        return InterlinkPeerScope.linkDown(peer, down)
      }
      const stop = n.subscribe((event) => {
        if (event.type === "dispatch-off") {
          if (peer.fatal === undefined) peer.fatal = event.failure
          InterlinkPeerScope.linkDown(peer, event.failure)
          return
        }
        peer.events.push(event)
        peer.latch.bump()
      })
      const unregister = n.registerHandlers(handlers)
      yield* Scope.addFinalizer(
        base.scope,
        Effect.sync(() => {
          stop()
          unregister()
        }),
      )
      yield* reconcile.resume()
      // K's handlers and the rounds due at resume are in place; N's dispatch gate has not been asked (K-FI-NH8).
      yield* InterlinkPeerScope.cut(peer, "k.resume.before-gate")
      const opened = yield* n.openDispatch(publish)
      yield* InterlinkPeerScope.cut(peer, "k.open.before-cut")
      // Read afresh: N's opening ran K's `publish`, and an event may have taken the links down since.
      if (
        opened.type === "open" &&
        readiness() === "publishing" &&
        peer.fatal === undefined &&
        n.dispatchState().type === "open"
      ) {
        yield* InterlinkPeerScope.advance(peer, "linked")
        peer.latch.bump()
        return
      }
      InterlinkPeerScope.linkDown(
        peer,
        opened.type === "off"
          ? opened.failure
          : (peer.fatal ?? (yield* failure("N's dispatch was not open at the cut"))),
      )
    })

    return { classify, publish, resume }
  })

export type Part = Effect.Success<ReturnType<typeof make>>
