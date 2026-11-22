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
  /** A fault before the lease: native start, links off. */
  | { readonly type: "off"; readonly peer: Bootstrap.NetworkBootstrap }
  /** A usable incumbent answered: the existing clean result. */
  | { readonly type: "incumbent" }
  /** The window ended with the lease still held and no usable registration: exit 75. */
  | { readonly type: "busy"; readonly message: string }

export interface Options<R = never> {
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

export const enrolled = <R>(
  reference: Reference,
  paths: FolderPaths,
  options: Options<R>,
): Effect.Effect<Started, never, Scope.Scope | R> =>
  Effect.gen(function* () {
    const prepared = yield* Effect.promise(() => Bootstrap.prepare(reference, paths, options.controls))
    if (!("vault" in prepared)) return { type: "off", peer: fixed(prepared) } as const
    while (true) {
      // The lease and its release are installed together: no interruption can fall between them.
      const taken = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const taken = Bootstrap.lease(prepared, holder)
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
      if ("fact" in taken) return { type: "off", peer: fixed(taken) } as const
      // Definitive Busy: never register natively across the held lease. Probe for a usable incumbent instead.
      const deadline = options.window()
      const left = () => Math.max(1, Math.ceil(deadline - performance.now()))
      const found = yield* options.incumbent.pipe(Effect.timeoutOption(Duration.millis(left())))
      if (Option.getOrElse(found, () => false)) {
        Bootstrap.abandon(prepared)
        return { type: "incumbent" } as const
      }
      if (performance.now() >= deadline) {
        const seen = Bootstrap.holder(prepared)
        Bootstrap.abandon(prepared)
        const kind = seen === undefined ? "unknown" : seen.kind === "helper" ? "an enrollment helper" : "another start"
        const detail =
          seen === undefined
            ? "unreadable"
            : `${kind}, PID ${seen.pid}, started ${seen.birth}, executable ${JSON.stringify(seen.executable)}`
        return {
          type: "busy",
          message: text.escape(
            `${text.leaseDeadline} Home ${JSON.stringify(paths.home)}; its holder diagnostic: ${detail}.`,
          ),
        } as const
      }
      yield* Effect.sleep(Duration.millis(Math.min(100, left())))
    }
  })
