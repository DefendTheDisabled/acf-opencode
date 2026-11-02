import type { PermissionApi } from "@opencode/client/effect/api"
import type { Agent } from "@opencode/schema/agent"
import type { Permission } from "@opencode/schema/permission"
import type { Session } from "@opencode/schema/session"
import type { Tool } from "@opencode/schema/tool"
import type { Effect, Scope } from "effect"
import type { AssertInput } from "../permission.js"
import type { Hooks, Registration } from "./registration.js"

export interface PermissionEvaluation {
  readonly sessionID: Session.ID
  readonly agent?: Agent.ID
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
  readonly source?: Permission.Source
  effect: Permission.Effect
  message?: string
}

export interface PermissionHooks {
  readonly evaluate: PermissionEvaluation
}

export type PermissionDomain = Pick<PermissionApi<unknown>, "list" | "get" | "reply"> & {
  readonly hook: Hooks<PermissionHooks>
  /**
   * Literal-action defaults apply to all agents before per-agent rules; later activation/call wins.
   * A user-global literal for the action with resource `*` suppresses that action's default.
   * Otherwise insert it before the action's first user-global resource-scoped literal, or after all globals if none.
   * Each call is independent and activation-owned, not caller-scoped: until its `dispose` or activation end.
   * Malformed rules or wildcard actions die; resource wildcards are allowed.
   */
  readonly defaults: (rules: Permission.Ruleset) => Effect.Effect<Registration, never, Scope.Scope>
  /**
   * Evaluates the session's permission rules and, when approval is required, prompts the user and
   * waits for the reply. Succeeds when allowed. A deny rule or a rejection with feedback fails with a
   * `Tool.Error` carrying the reason; a plain rejection ends the current step.
   */
  readonly assert: (input: AssertInput) => Effect.Effect<void, Tool.Error>
}
