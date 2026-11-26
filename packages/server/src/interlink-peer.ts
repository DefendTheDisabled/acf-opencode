// ACF: CP-ocp-114 §2.2 steps 3-4, §2.2a (N-07). The enrolled start's runtime entry, which the CLI loads only after the
// pure entry found a reference: FFI preparation and the vault's parent-folder walk, then the exact home lease alone,
// immediately before `start`, its release installed with it. Contention probes for a usable incumbent within the
// start's one contender window. It reaches N's runtime, never the issuer: the helper's entry alone does.
export * as InterlinkPeer from "./interlink-peer"

import { InterlinkNetworkBootstrap as Bootstrap } from "@opencode/core/acf/interlink/network/bootstrap"
import type { FolderPaths, Reference } from "@opencode/core/acf/interlink/network/store"
import type { NTestControls } from "@opencode/core/acf/interlink/network/test"
import { InterlinkNetworkText as text } from "@opencode/core/acf/interlink/network/text"
import { Duration, Effect, Option, type Scope } from "effect"

export type Started =
  /** The lease is held until the caller's scope closes, after every later cleanup. */
  | { readonly type: "leased"; readonly peer: Bootstrap.NetworkBootstrap }
  /** A fault before any contention, or an unproved binding whose lease was free: native start, links off. */
  | { readonly type: "off"; readonly peer: Bootstrap.NetworkBootstrap }
  /** A usable incumbent answered: the existing clean result. */
  | { readonly type: "incumbent" }
  /** The window ended with the lease last observed held and no usable registration: exit 75. */
  | { readonly type: "busy"; readonly message: string }
  /** The window ended after a Busy with the lease's later observations faults: an ordinary failure, no native start. */
  | { readonly type: "unverified"; readonly message: string }

export interface Options<R = never> {
  /** The start's one database path, captured after the saved environment: it must lie inside this home. */
  readonly database: string
  /** The existing bounded incumbent probe: true when a usable registration answers. */
  readonly incumbent: Effect.Effect<boolean, never, R>
  /** The start's one contender deadline on `performance.now()`, set at its first contention and never reset. */
  readonly window: () => number
  readonly controls?: NTestControls
}

const fixed = (value: Bootstrap.Fixed): Bootstrap.NetworkBootstrap => ({ bootstrap: () => Effect.succeed(value) })
const holder = {
  kind: "service" as const,
  pid: process.pid,
  birth: new Date(performance.timeOrigin).toISOString(),
  executable: process.execPath,
}
const CADENCE_MS = 100

/**
 * The managed start's N half for a home whose actual state folder holds this reference. Its home is the record's own,
 * not a launch variable (N1): the folders the start actually uses, data and state, are then held to the record's binding
 * before any lease, so a copy carrying the reference is links off and never contends for the original's lease.
 */
export const enrolled = <R>(
  reference: Reference,
  roots: Pick<FolderPaths, "data" | "state">,
  options: Options<R>,
): Effect.Effect<Started, never, Scope.Scope | R> =>
  Effect.gen(function* () {
    const paths: FolderPaths = { home: reference.homeRoot, data: roots.data, state: roots.state }
    // Bracketed from the moment it opens: an interruption at any later point, contention included, closes the vault.
    const opened = yield* Effect.acquireRelease(
      Effect.promise(() => Bootstrap.prepare(reference, paths, options.database, options.controls)),
      (opened) =>
        Effect.sync(() => {
          const held = "vault" in opened ? opened : "unproved" in opened ? opened.unproved : undefined
          if (held) Bootstrap.abandon(held)
        }),
    )
    if (!("vault" in opened) && !("unproved" in opened)) return { type: "off", peer: fixed(opened) } as const
    // A registry busy past its wait leaves the binding unproved: the start still fences on the exact home lease as
    // before N1 (a held lease is contention, as below), but lets a free one go at once and is links off, store-busy.
    const unproved = "unproved" in opened ? opened.fixed : undefined
    const prepared = "unproved" in opened ? opened.unproved : opened
    let deadline: number | undefined
    // The most recent acquisition's outcome: a definitive Busy, or a fault's observed detail after one.
    let last: { type: "busy" } | { type: "fault"; detail: string } = { type: "busy" }
    // Whether any acquisition found the lease held: only then may an expiry say the identity was seen held.
    let held = false
    const left = () => deadline! - performance.now()
    const expired = () => {
      if (last.type === "fault")
        return { type: "unverified", message: text.unverified(paths.home, last.detail, held) } as const
      const seen = Bootstrap.holder(prepared)
      const detail =
        seen === undefined
          ? "unreadable"
          : `${seen.kind === "helper" ? "an enrollment helper" : "another start"}, PID ${seen.pid}, started ${seen.birth}, executable ${JSON.stringify(seen.executable)}`
      return { type: "busy", message: text.busy(paths.home, detail) } as const
    }
    while (true) {
      // The same monotonic deadline is checked before every further acquisition or probe.
      if (deadline !== undefined && left() <= 0) return expired()
      // The lease and its release are installed together: no interruption can fall between them. Its release
      // (after every later cleanup, the address worker joined first) then closes the vault before the bracket does.
      const taken = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const taken = Bootstrap.lease(prepared, holder, !unproved)
          if ("release" in taken && unproved) {
            // Free when probed: no helper or start held this home then. Never kept unproved; the vault closes now.
            taken.release()
            Bootstrap.abandon(prepared)
            return { type: "free" } as const
          }
          if ("release" in taken)
            yield* Effect.addFinalizer(() =>
              Effect.promise(() => Bootstrap.release(prepared, taken)).pipe(
                Effect.catchCause((cause) => Effect.logError("could not release the enrolled home lease", { cause })),
              ),
            )
          return taken
        }),
      )
      if ("release" in taken) {
        yield* options.controls?.cut?.("n.lease.acquired") ?? Effect.void
        return { type: "leased", peer: Bootstrap.handle(prepared, taken) } as const
      }
      if (taken.type === "free") return { type: "off", peer: fixed(unproved!) } as const
      // A fault before any contention is links off with native on; the unused vault closes now, not at shutdown. After
      // a definitive Busy, or with the binding unproved, a fault proves nothing about the holder: the fence against a
      // native start across that lease stays until the lease or an incumbent settles it, and an expiry then reports
      // what it last observed (unverified, never exit 75 without a Busy).
      if (taken.type === "fault" && deadline === undefined && !unproved) {
        Bootstrap.abandon(prepared)
        return { type: "off", peer: fixed(taken.fixed) } as const
      }
      last = taken.type === "fault" ? { type: "fault", detail: taken.detail } : { type: "busy" }
      if (taken.type === "busy") held = true
      deadline ??= options.window()
      if (left() <= 0) return expired()
      const found = yield* options.incumbent.pipe(Effect.timeoutOption(Duration.millis(Math.max(1, left()))))
      if (Option.getOrElse(found, () => false)) return { type: "incumbent" } as const
      if (left() <= 0) return expired()
      yield* Effect.sleep(Duration.millis(Math.max(1, Math.min(CADENCE_MS, left()))))
    }
  })
