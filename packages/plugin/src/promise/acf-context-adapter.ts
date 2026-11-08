import { Effect, Predicate } from "effect"
import type { Context, Scope } from "effect"
import type { ContextDomain as HostContext } from "../effect/acf-context.js"
import type { ContextDomain } from "./acf-context.js"

const callback = <A>(run: () => A | Promise<A>): Effect.Effect<A> =>
  Effect.suspend(() => {
    const value = run()
    return Predicate.isPromiseLike(value) ? Effect.promise(() => Promise.resolve(value)) : Effect.succeed(value)
  })

/** Promise callbacks follow the house adapter convention, including plain-JS synchronous returns. */
export function contextFromEffect(host: HostContext, runtime: Context.Context<Scope.Scope>): ContextDomain {
  const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromiseWith(runtime)(effect)
  return {
    api: host.api,
    register: async (input) => {
      const registration = await run(
        host.register({
          ...input,
          owns: (...args) => callback(() => input.owns(...args)),
          hooks: {
            preRender: (input2) => callback(() => input.hooks.preRender(input2)),
            project: (input2) => callback(() => input.hooks.project(input2)),
            floor: (input2) => callback(() => input.hooks.floor(input2)),
            prepared: (input2) => callback(() => input.hooks.prepared(input2)),
            lifecycle: (input2) => callback(() => input.hooks.lifecycle(input2)),
          },
        }),
      )
      return { dispose: () => run(registration.dispose()) }
    },
    view: (id, options) => run(host.view(id, options)),
    bodies: (id, ids, options) => run(host.bodies(id, ids, options)),
    commit: (id, input) => run(host.commit(id, input)),
    readings: (id, options) => run(host.readings(id, options)),
  }
}
