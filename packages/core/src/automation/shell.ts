export * as AutomationShell from "./shell.js"

import type { Automation } from "@opencode/schema/automation"
import { Effect } from "effect"
import { Agent } from "../agent.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { Permission } from "../permission.js"
import { Plugin } from "../plugin/service.js"
import type { SessionSchema } from "../session/schema.js"
import { Shell } from "../shell.js"
import { ShellPermissions } from "../shell/permissions.js"
import { ShellSelect } from "../shell/select.js"
import { type Invocation, matchesAuthor } from "./author.js"

export const authorize = Effect.fnUntraced(function* (
  owner: SessionSchema.Info,
  name: string,
  trigger: Automation.Trigger,
  action: Automation.ShellAction,
  invocation?: Invocation,
) {
  // ACF: dormant pending qualification. Only an authenticated tool invocation can bind the exact ask to its issuer.
  if (!invocation) return yield* Effect.fail("Create a command automation with the session's current agent")
  yield* Plugin.awaitActivation
  const agents = yield* Agent.Service
  const agent = yield* agents.select(owner.agent)
  if (!matchesAuthor(owner, agent.info, invocation))
    return yield* Effect.fail("Create the automation with the session's current agent")
  const select = yield* ShellSelect.Service
  const environment = yield* Environment.Service
  const access = yield* FileAccess.Service
  const program = yield* select.resolve({ priority: "compat" })
  const target = yield* access
    .resolve({
      path: ".",
      base: { absolute: owner.location.directory, environment },
      kind: "directory",
    })
    .pipe(Effect.mapError((error) => error.message))
  yield* ShellPermissions.authorize(access, {
    command: action.command,
    program,
    target,
    context: {
      sessionID: invocation.sessionID,
      agent: invocation.agent,
      messageID: invocation.source.messageID,
      id: invocation.source.id,
    },
    once: true,
    policy: Effect.succeed(Permission.Policy.fromRules(agent.info?.permissions ?? [], owner.permissions ?? [])),
    metadata: { automation: name, trigger, unattended: true, command: action.command },
  }).pipe(
    Effect.mapError((error) =>
      error instanceof Permission.BlockedError || error instanceof Permission.CorrectedError ? error : error.message,
    ),
  )
})

// Approved once at creation (see authorize); runs intentionally don't recheck permissions. Pause or delete to stop future runs.
export const start = Effect.fnUntraced(function* (
  owner: SessionSchema.Info,
  action: Automation.ShellAction,
  directory: string,
) {
  yield* Plugin.awaitActivation
  const shell = yield* Shell.Service
  const select = yield* ShellSelect.Service
  const program = yield* select.resolve({ priority: "compat" })
  const info = yield* shell.create(
    { command: action.command, cwd: directory, shell: program, metadata: { sessionID: owner.id } },
    (input) =>
      Effect.sync(() => {
        // Hooks can set the environment, but the stored command and its working directory are fixed.
        input.command = action.command
        input.cwd = directory
        input.shell = program
        input.timeout = 0
      }),
  )
  return shell.result(info).pipe(Effect.onInterrupt(() => shell.stop(info.id, "killed").pipe(Effect.ignore)))
})
