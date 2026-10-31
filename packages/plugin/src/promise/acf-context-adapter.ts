import { Effect } from "effect"
import type { Context, Scope } from "effect"
import type { ContextDomain as HostContext } from "../effect/acf-context.js"
import type { ContextDomain } from "./acf-context.js"

/** Promise callbacks follow the house adapter convention, including plain-JS synchronous returns. */
export function contextFromEffect(host: HostContext, runtime: Context.Context<Scope.Scope>): ContextDomain {
  const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromiseWith(runtime)(effect)
  return {
    register: async (input) => {
      const registration = await run(
        host.register({
          ...input,
          owns: (...args) => Effect.promise(() => Promise.resolve(input.owns(...args))),
          hooks: {
            preRender: (input2) => Effect.promise(() => Promise.resolve(input.hooks.preRender(input2))),
            project: (input2) => Effect.promise(() => Promise.resolve(input.hooks.project(input2))),
            floor: (input2) => Effect.promise(() => Promise.resolve(input.hooks.floor(input2))),
            prepared: (input2) => Effect.promise(() => Promise.resolve(input.hooks.prepared(input2))),
            lifecycle: (input2) => Effect.promise(() => Promise.resolve(input.hooks.lifecycle(input2))),
          },
        }),
      )
      return { dispose: () => run(registration.dispose()) }
    },
    view: (id, options) => run(host.view(id, options)),
    bodies: (id, ids, options) => run(host.bodies(id, ids, options)),
    commit: (id, input) => run(host.commit(id, input)),
    readings: (id, options) => run(host.readings(id, options)),
    release: (id) => run(host.release(id)),
    reenroll: (id) => run(host.reenroll(id)),
  }
}
