export * as ContextBinding from "./binding.js"

import { Scope } from "effect"
import { CONTEXT_API_VERSION, type ContextDomain } from "@opencode/plugin/effect/acf-context"
import type { ContextCommit } from "./commit.js"
import type { ContextOwners } from "./owners.js"

/** M1b/M1c supply complete implementations at M1 composition; no unsupported-method substitutes. */
export interface Input {
  readonly owners: Pick<ContextOwners.Interface, "register">
  readonly commits: ContextCommit.Interface
  readonly shared: Pick<ContextDomain, "view" | "bodies" | "readings">
}
export type Factory = (caller: string, scope: Scope.Scope) => ContextDomain

/** Caller identity and registration lifetime come from activation, never plugin-supplied commit data or ambient scope. */
export const make =
  (input: Input): Factory =>
  (caller, scope) => ({
    api: { major: CONTEXT_API_VERSION, features: [] },
    ...input.shared,
    register: (registration) => input.owners.register(caller, registration).pipe(Scope.provide(scope)),
    commit: (sessionID, batch) => input.commits.commit(caller, sessionID, batch),
  })
