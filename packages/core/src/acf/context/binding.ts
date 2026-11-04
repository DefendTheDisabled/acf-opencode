export * as ContextBinding from "./binding.js"

import { Scope } from "effect"
import type { ContextDomain } from "@opencode/plugin/effect/acf-context"
import { CONTEXT_API_FEATURES, CONTEXT_API_VERSION } from "@opencode/plugin/effect/acf-context"
import type { ContextCommit } from "./commit.js"
import type { ContextOwners } from "./owners.js"

/** M1b/M1c supply complete implementations at M1 composition; no unsupported-method substitutes. */
export interface Input {
  readonly owners: Pick<ContextOwners.Interface, "register">
  readonly commits: ContextCommit.Interface
  readonly shared: Pick<ContextDomain, "view" | "bodies" | "readings">
}
export type Factory = (caller: string, scope: Scope.Scope, source?: string) => ContextDomain

/** Caller identity and registration lifetime come from activation, never plugin-supplied commit data or ambient scope. */
export const make =
  (input: Input): Factory =>
  (caller, scope, source) => ({
    ...input.shared,
    api: { major: CONTEXT_API_VERSION, features: CONTEXT_API_FEATURES },
    register: (registration) => input.owners.register(caller, registration, source).pipe(Scope.provide(scope)),
    commit: (sessionID, batch) => input.commits.commit(caller, sessionID, batch),
  })
