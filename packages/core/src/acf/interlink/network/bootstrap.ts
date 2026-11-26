// ACF: CP-ocp-114 §2.2 steps 3-7 (N-07). An enrolled start's N half, in its order. `prepare`, before the lease: open
// the vault, walk its parent folders once, and compare the reference's folders with this home's. `lease`, immediately
// before `start`: the exact home lease alone. The handle's `bootstrap`, at the top of boot after registration: the
// registry guard within the setup wait, the attach, and this boot's fixed fact with N's local surface. Every catchable
// fault becomes a typed fact; an interruption propagates. No issuer, renewal or K storage rule is reached here.
export * as InterlinkNetworkBootstrap from "./bootstrap.js"

import { Cause, Effect, Exit, type Scope } from "effect"
import type { NetworkInput } from "../contract.js"
import type { EnrollmentFact, PeerSetupCause, PeerSetupFailure } from "./contract.js"
import { InterlinkNetworkSettings } from "./settings.js"
import { InterlinkNetworkSetup } from "./setup.js"
import { InterlinkNetworkStore as Store } from "./store.js"
import type { NTestControls } from "./test.js"
import { InterlinkNetworkText as text } from "./text.js"
import { InterlinkNetworkTransport } from "./transport.js"

declare const marked: unique symbol
/** The disable-startup marker's `not-active`. Only the pure startup entry's marker handle builds one. */
export type MarkerFailure = PeerSetupFailure & { readonly cause: "not-active"; readonly [marked]: true }

/**
 * This boot's fixed input to K (step 7). An `absent` fact carries an N diagnostic only as the marker's `off`: an
 * ordinary never-enrolled home passes no handle at all, so K's never-joined lines are unchanged. Every other fact
 * comes from a positive proof, or from a fault before one (`unavailable`), never a guessed own ID.
 */
export type Fixed =
  | {
      readonly fact: { readonly type: "absent" }
      readonly dispatchState: () => { readonly type: "off"; readonly failure: MarkerFailure }
    }
  /** A fault before proof, or a proved end: the fact alone, with no local surface and no own-ID seam. */
  | ({ readonly fact: Extract<EnrollmentFact, { type: "unavailable" | "retired" }> } & { readonly [K in Seam]?: never })
  /** A proved active grant: N's whole local surface, its own ID from that proof. */
  | ({ readonly fact: Extract<EnrollmentFact, { type: "active" }> } & Required<Pick<NetworkInput, Seam>>)
type Seam = Exclude<keyof NetworkInput, "fact">

/** The opaque handle `Lifecycle.peer` carries (step 5): N's half of boot, given the application scope it owns. */
export interface NetworkBootstrap {
  readonly bootstrap: (application: Scope.Scope) => Effect.Effect<Fixed>
}

export interface Prepared {
  readonly vault: Store.Vault
  readonly reference: Store.Reference
  readonly paths: Store.FolderPaths
  readonly controls: NTestControls
}

/**
 * The registry stayed busy past its setup wait, so the binding is unproved (CP-ocp-114 2.2 step 3). The start still
 * fences on the exact home lease, as before N1: a held lease is contention, while a free one is let go at once and the
 * start is links off with `fixed`. An unproved binding never keeps that lease.
 */
export interface Unproved {
  readonly unproved: Prepared
  readonly fixed: Fixed
}

/** A fault before positive proof: links off, native on. Only a store error's own message is shown. */
export function unavailable(cause: PeerSetupCause, error?: unknown, clock: () => number = Date.now): Fixed {
  const known = error instanceof Store.StoreError
  const failure: PeerSetupFailure = {
    cause: known ? error.cause : cause,
    observation: text.failure(known ? error.cause : cause, known && !error.wrapped ? error.message : undefined),
    since: clock(),
  }
  return { fact: { type: "unavailable", failure } }
}

/**
 * Step 3, before the lease: the runtime, FFI preparation and the vault's one parent-folder walk, then the folders and
 * the start's one database path compared with the enrollment. The key folder is the credential's, checked when the
 * key is loaded after the grant is proved, so its fault cannot hide a proved grant. The caller closes the vault.
 */
export async function prepare(
  reference: Store.Reference,
  paths: Store.FolderPaths,
  database: string,
  controls: NTestControls = {},
): Promise<Prepared | Fixed | Unproved> {
  if (!Store.runtimeSupported()) return unavailable("runtime", undefined, controls.clock)
  let vault: Store.Vault
  try {
    // The vault's parent folders, walked once per boot (lead decision A); a vault inside these folders is refused.
    vault = await Store.open(reference.vault, {
      ancestors: true,
      leaseOnly: true,
      outside: [paths.data, paths.state],
      outsideIfPresent: paths.home,
      controls: controls.store,
    })
  } catch (error) {
    return unavailable("vault", error, controls.clock)
  }
  try {
    // A copy or a move is links off here, before any lease, not false contention.
    if (!vault.matches(reference, paths))
      throw new Store.StoreError("home-mismatch", "The enrollment reference does not name these folders and this vault")
    // The observed reason is the detail; the enrollment helper refuses the same shapes before enrolling.
    const problem = vault.databaseProblem(paths.home, database)
    if (problem !== undefined) throw new Store.StoreError("home-mismatch", problem)
  } catch (error) {
    close(vault)
    return unavailable("home-mismatch", error, controls.clock)
  }
  let sawBusy = false
  try {
    // N1: attach's binding predicate, before the lease, under 2.3's same bounded guard wait. The home is the record's
    // own, so data and state must be the very folders it binds: a copy, a nested one included, never reaches the
    // original's lease. Persistent Busy leaves it unproved: store-busy until the next start, after the lease fence.
    const settings = InterlinkNetworkSettings.make(controls.settings)
    const bound = await Effect.runPromise(
      InterlinkNetworkSetup.acquire(
        () => {
          const result = vault.bindsBeforeLease(reference, paths)
          if (result !== true && result !== false) sawBusy = true
          return result
        },
        { budgetMs: settings.registrySetupWaitMs },
      ),
    )
    if (bound === true) return { vault, reference, paths, controls }
    if (bound !== false)
      return {
        unproved: { vault, reference, paths, controls },
        fixed: unavailable("store-busy", undefined, controls.clock),
      }
    close(vault)
    return unavailable(
      "home-mismatch",
      new Store.StoreError("home-mismatch", "The actual home, data or state folder does not match its binding"),
      controls.clock,
    )
  } catch (error) {
    // After a Busy, a fault proves no free home either: the start still fences on its lease, then reports this fault.
    if (sawBusy)
      return { unproved: { vault, reference, paths, controls }, fixed: unavailable("vault", error, controls.clock) }
    close(vault)
    return unavailable("vault", error, controls.clock)
  }
}

/**
 * Step 4, immediately before `start`: the exact home lease alone. Busy is contention; a fault is reported, with only a
 * store error's own message as its observed detail.
 */
export function lease(
  prepared: Prepared,
  holder: Store.LeaseHolder,
  /** False for an unproved start's probe, which lets the lease go at once: no holder diagnostic is written for it. */
  describe = true,
): Store.HomeLease | { type: "busy" } | { type: "fault"; fixed: Fixed; detail: string } {
  try {
    const taken = prepared.vault.lease(prepared.paths.home, holder, false, describe)
    return "type" in taken ? { type: "busy" } : taken
  } catch (error) {
    const detail =
      error instanceof Store.StoreError && !error.wrapped ? error.message : "the home lease could not be opened"
    return { type: "fault", fixed: unavailable("vault", error, prepared.controls.clock), detail }
  }
}

/** The holder diagnostic of the lease a refused start met: what it names, never authority over it. */
export const holder = (prepared: Prepared) => prepared.vault.holder(prepared.paths.home)

/** After every other cleanup: join a running address publication, then release the lease and close the vault. */
export async function release(prepared: Prepared, held?: Store.HomeLease) {
  if (held) {
    await prepared.vault.addressSettled(held)
    held.release()
  }
  close(prepared.vault)
}

/** A vault with no lease left open: its close cannot meet a live read or publication. */
export function abandon(prepared: Prepared) {
  close(prepared.vault)
}

function close(vault: Store.Vault) {
  try {
    vault.close()
  } catch {
    // Its handles close with the process; nothing more was written.
  }
}

/** Steps 6-7: the handle boot runs at its top, before any construction. */
export function handle(prepared: Prepared, held: Store.HomeLease): NetworkBootstrap {
  return { bootstrap: (scope) => bootstrap(prepared, held, scope) }
}

const bootstrap = (prepared: Prepared, held: Store.HomeLease, scope: Scope.Scope): Effect.Effect<Fixed> => {
  const { controls } = prepared
  const clock = controls.clock ?? Date.now
  return Effect.gen(function* () {
    const settings = InterlinkNetworkSettings.make(controls.settings)
    yield* controls.cut?.("n.bootstrap.before-registry") ?? Effect.void
    // A test's fault at the attach, before its guarded proof: an attach fault. Interruption propagates.
    const cut = yield* Effect.exit(controls.cut?.("n.bootstrap.before-attach") ?? Effect.void)
    if (Exit.isFailure(cut))
      return Cause.hasInterruptsOnly(cut.cause)
        ? yield* Effect.failCause(cut.cause)
        : unavailable("attach", undefined, clock)
    // The guard's one bounded retry (§2.3's two seconds), not a whole-bootstrap deadline.
    const attached = yield* InterlinkNetworkSetup.acquire(
      () => {
        try {
          return prepared.vault.attach(prepared.reference, prepared.paths, held, clock)
        } catch (error) {
          // Startup's folders, already compared with the reference before the lease, now differ from the
          // registry's binding or the held lease: the late tuple mismatch (2.2a), not an early copy refusal.
          if (error instanceof Store.StoreError && error.cause === "home-mismatch")
            throw new Store.StoreError("attach", error.message, error.wrapped)
          throw error
        }
      },
      { budgetMs: settings.registrySetupWaitMs, stopped: () => scope.state._tag === "Closed" },
    )
    if (!(attached instanceof Store.Provider)) return unavailable("store-busy", undefined, clock)
    if (attached.fact.type === "retired") return { fact: attached.fact } satisfies Fixed
    const services = yield* Effect.context<never>()
    const transport = InterlinkNetworkTransport.make({
      provider: attached,
      scope,
      services,
      settings: controls.settings,
      controls: controls.transport,
    })
    return {
      fact: attached.fact,
      validity: transport.validity,
      labels: transport.labelSnapshot,
      resolve: transport.resolve,
      deliver: transport.deliver,
      query: transport.query,
      attemptDeadline: transport.attemptDeadline,
      ownServiceID: transport.ownServiceID,
      registerHandlers: transport.registerHandlers,
      openDispatch: transport.openDispatch,
      dispatchState: transport.dispatchState,
      subscribe: transport.subscribe,
    } satisfies Fixed
  }).pipe(
    // The whole non-interrupt cause, FFI throws and defects included: never boot's registered-failed path. A store
    // error keeps its own cause, and its message unless it wraps another error; every other fault is reported as
    // `vault` with that template alone. No further classification is made, and no identity is guessed.
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.sync(() => unavailable("vault", Cause.squash(cause), clock)),
    ),
  )
}
