export * as ShellTool from "./shell.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ShellCreateBefore } from "@opencode/plugin/effect/shell"
import type { Tool } from "@opencode/schema/tool"
import { Deferred, Effect, Option, Schema, Scope } from "effect"
import path from "path"
import { Config } from "../../config.js"
import { Environment } from "../../environment/index.js"
import { Job } from "../../job.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { NonNegativeInt } from "../../schema.js"
import { Session } from "../../session.js"
import { SessionSchema } from "../../session/schema.js"
import { SessionMessage } from "../../session/message.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { Shell } from "../../shell.js"
import { ShellParse } from "../../shell/parse.js"
import { ShellSelect } from "../../shell/select.js"
import { ShellResult } from "../../shell/result.js"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { Location } from "../../location.js"
import { WorkDir } from "../../work-dir.js"
import { ServiceFile } from "../../service-file.js"

export const name = "shell"
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1_000

const BACKGROUND_INSTRUCTION =
  "You will be notified automatically when the command finishes. The notification will include the command's output. Unless the user explicitly asks otherwise, DO NOT poll for completion, even if you need the final result to continue. Repeatedly sleeping and reading or searching the output file is polling, not useful work. You may read the current output if it lets you do useful work now, but do not repeatedly check it while waiting for the command to finish. Keep working on anything that does not depend on the result. If you have nothing else to do, end your response; you will be resumed automatically when the command finishes."
const ATTACHED_INSTRUCTION =
  "This command is attached: in a subagent invocation, ending your response before its result arrives is a yield and does not return to your caller."
const UNATTACHED_INSTRUCTION =
  "This command is not attached: ending your response before its result arrives returns to your caller without it. Start a command with attach when your caller needs its result."
const OS =
  process.platform === "darwin"
    ? "macOS"
    : process.platform === "win32"
      ? "Windows"
      : process.platform === "linux"
        ? "Linux"
        : process.platform
const description = (shell?: string, tmp?: string, work?: string) =>
  [
    "Execute a shell command and return its output.",
    ...(shell ? [`Commands run on ${OS} using ${shell}.`] : []),
    "Quote file paths containing spaces or special characters.",
    "Prefer dedicated tools over shell commands when possible.",
    ...(tmp && work
      ? [
          `This shell's TEMP, TMP and TMPDIR resolve to ${tmp} unless a plugin overrides them; that folder is for programs' own temporary files. OPENCODE_WORK_DIR is ${work}, the default for your working files.`,
        ]
      : tmp
        ? [`This shell's TEMP, TMP and TMPDIR resolve to ${tmp} unless a plugin overrides them.`]
        : []),
    "When output is large, the full result is saved to a file and a truncated preview is returned.",
    "Rely on automatic truncation unless filtering the output is more useful.",
    "Commands accept an optional timeout, background commands have no timeout by default.",
    "Background commands return immediately, and you will be notified when they complete.",
  ].join(" ")

export const Input = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  workdir: Schema.optionalKey(Schema.String).annotate({
    description:
      "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.",
  }),
  timeout: Schema.optionalKey(NonNegativeInt).annotate({
    description: `Timeout in milliseconds. Set to 0 to disable the timeout. Defaults to ${DEFAULT_TIMEOUT_MS} for foreground commands. Background commands have no timeout by default.`,
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion.",
  }),
  attach: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "With background: keep this command attached until its result arrives. In a subagent invocation, ending your response before then is a yield and does not return to your caller; a top-level session is not held. For a command that ends on its own, attach when your caller needs its result or exit, or you need it before you finish; without attach, your response can return to your caller before the result arrives. Do not attach a server or watcher: it would hold a subagent until stopped.",
  }),
})

const StructuredOutput = Schema.Struct({
  exit: Schema.optionalKey(Schema.Number),
  signal: Schema.optionalKey(Schema.String),
  shellID: Schema.optionalKey(Schema.String),
  truncated: Schema.Boolean,
  timeout: Schema.optionalKey(Schema.Boolean),
})

const Output = Schema.Struct({
  ...StructuredOutput.fields,
  output: Schema.String,
  status: Schema.optionalKey(Schema.Literals(["completed", "running"])),
})

type Output = typeof Output.Type

const resultMessages = (output: Output, note?: string) => {
  const notice =
    output.status === "running"
      ? note
        ? `${BACKGROUND_INSTRUCTION} ${note}`
        : BACKGROUND_INSTRUCTION
      : ShellResult.notice(output)
  return [...(output.output ? [output.output] : []), ...(notice ? [notice] : [])]
}

const toolResult = (output: Output, notificationID?: SessionMessage.ID, note?: string) => {
  return {
    output,
    content: resultMessages(output, notificationID !== undefined ? ATTACHED_INSTRUCTION : note).map((text) => ({
      type: "text" as const,
      text,
    })),
    metadata: {
      status: output.status,
      ...ShellResult.metadata(output),
      ...(output.shellID !== undefined ? { shellID: output.shellID } : {}),
      ...(notificationID === undefined ? {} : { attach: true, notificationID }),
    },
  }
}

const backgroundResult = (shellID: string, file: string) => ({
  output: `Command moved to the background (shell ID: ${shellID}).\nOutput is streaming to: ${file}`,
  shellID,
  truncated: false,
  status: "running" as const,
})

export const Plugin = {
  id: "opencode.tool.shell",
  effect: Effect.fn("ShellTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const subagents = yield* Effect.serviceOption(SubagentJob.Service)
    const scope = yield* Scope.Scope
    const environment = yield* Environment.Service
    const access = yield* FileAccess.Service
    const shell = yield* Shell.Service
    const shellSelect = yield* ShellSelect.Service
    const compatibleShell = shellSelect.resolve({ priority: "compat" })
    const permission = yield* Permission.Service
    const config = yield* Config.Service
    const global = yield* Global.Service
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const serviceFile = yield* ServiceFile.Metadata
    const tmp = location.workspaceID === undefined && global.systemTmp !== undefined ? global.tmp : undefined

    const prepare = Effect.fn("ShellTool.prepare")(function* (invocation: ShellCreateBefore, context: Tool.Context) {
      const source = {
        type: "tool" as const,
        messageID: context.messageID,
        id: context.id,
      }
      const target = yield* access.resolve({ path: invocation.cwd, kind: "directory" })
      invocation.cwd = target.absolute
      const timeout = invocation.timeout
      // CP-ocp-062: scan with the post-hook environment, so $env: paths resolve to what the command will see, and
      // receive filesystem operands as exact named paths (DD-1), resolved below.
      const parsed = yield* ShellParse.scan(invocation.command, invocation.shell, target.absolute, {
        env: invocation.env,
        paths: true,
      })
      const directories = yield* Effect.forEach(parsed.directories, (directory) =>
        access.resolve({
          path: FileAccess.resolvePath(target.absolute, directory),
          kind: "directory",
        }),
      )
      const paths = yield* Effect.forEach(parsed.paths ?? [], (operand) =>
        Effect.gen(function* () {
          const absolute = FileAccess.resolvePath(target.absolute, operand.path)
          const cmd = ShellSelect.name(invocation.shell) === "cmd"
          const relative = !path.isAbsolute(FSUtil.windowsPath(operand.path))
          const same = path.parse(absolute).root.toLowerCase() === path.parse(target.absolute).root.toLowerCase()
          // Relative expansion keeps the segment-aligned shared cwd prefix literal, even if it contains brackets.
          const shared =
            relative && same
              ? (() => {
                  // Walk what was typed, not the cleaned path: `../same[1]` reintroduces a real class.
                  const input = FSUtil.windowsPath(operand.path)
                  const parts = (process.platform === "win32" ? input.replace(/^[A-Za-z]:/, "") : input).split(
                    process.platform === "win32" ? /[\\/]/ : /\//,
                  )
                  const levels = parts.reduce(
                    (state, part) => {
                      const depth = state.depth + (part === ".." ? -1 : part === "" || part === "." ? 0 : 1)
                      return { depth, min: Math.min(state.min, depth) }
                    },
                    { depth: 0, min: 0 },
                  )
                  const parent = FileAccess.resolvePath(target.absolute, Array(-levels.min).fill("..").join(path.sep))
                  return Math.min(absolute.length, parent.length + (parent.endsWith(path.sep) ? 0 : 1))
                })()
              : 0
          const found = operand.kind === "pattern" ? (cmd ? /[?*]/ : /[?*[]/).exec(absolute.slice(shared)) : undefined
          const wildcard = found ? shared + found.index : undefined
          if (wildcard !== undefined) {
            // Resolve the complete expression before choosing its static approval parent: `..` can escape it.
            const prefix = absolute.slice(0, wildcard)
            const parent = prefix.slice(0, Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\")) + 1)
            const selected = yield* access.resolve({ path: parent, kind: "directory" })
            const pattern = absolute.replaceAll("\\", "/")
            return {
              target: selected.externalDirectory
                ? {
                    ...selected,
                    externalDirectory: {
                      ...selected.externalDirectory,
                      resource: pattern,
                      // Native rules have no bracket-class semantics. Show it unchanged, but never save a wider rule.
                      save:
                        selected.externalDirectory.save === undefined ||
                        operand.unsavable ||
                        (!cmd && pattern.slice(shared).includes("[")) ||
                        pattern.endsWith(" *") ||
                        /^\/\/[?.]\//.test(pattern)
                          ? undefined
                          : pattern,
                    },
                  }
                : selected,
              pattern,
              prefix: cmd ? pattern.length : shared,
            }
          }
          // Like v1: an inaccessible stat does not prevent permission review of the containing directory.
          const directory = operand.kind === "directory" || (yield* fs.isDir(absolute))
          const selected = yield* access.resolve({ path: absolute, kind: directory ? "directory" : "file" })
          return {
            target:
              selected.externalDirectory && (operand.literal || operand.kind === "pattern")
                ? {
                    ...selected,
                    externalDirectory: {
                      ...selected.externalDirectory,
                      save:
                        selected.externalDirectory.save === undefined ? undefined : selected.externalDirectory.resource,
                    },
                  }
                : selected,
            pattern: undefined,
            prefix: undefined,
          }
        }),
      )
      const patterns = paths.flatMap((item) => (item.pattern === undefined ? [] : [item.pattern]))
      const prefixes = Object.fromEntries(
        patterns.map((pattern) => [
          pattern,
          Math.min(...paths.filter((item) => item.pattern === pattern).map((item) => item.prefix ?? 0)),
        ]),
      )
      yield* access.authorizeExternal(
        [target, ...directories, ...paths.map((item) => item.target)],
        context,
        patterns.length ? { [Permission.PATTERNS]: patterns, [Permission.PREFIXES]: prefixes } : undefined,
        { intent: "shell" },
      )
      if (parsed.commands.length > 0)
        yield* permission.assert({
          action: name,
          resources: parsed.commands.map((command) => command.resource),
          save: parsed.commands.map((command) => command.save),
          sessionID: context.sessionID,
          agent: context.agent,
          source,
        })
      // Approval can outlive the directory, so validate immediately before spawning.
      const workdir = yield* Environment.typeFollowing(environment.files, target.absolute).pipe(
        Effect.catchTag("Environment.NotFound", () =>
          Effect.fail(new Error(`Working directory does not exist: ${target.absolute}`)),
        ),
      )
      if (workdir !== "directory")
        return yield* Effect.fail(new Error(`Working directory is not a directory: ${target.absolute}`))
      return timeout
    })

    const notifyWhenDone = Effect.fn("ShellTool.notifyWhenDone")(
      function* (
        sessionID: SessionSchema.ID,
        id: string,
        shellID: string,
        command: string,
        settled: Deferred.Deferred<Output>,
      ) {
        const info = (yield* jobs.wait({ id })).info
        if (!info || info.status === "running") return
        const output = info.status === "completed" ? yield* Deferred.await(settled) : undefined
        const text = output
          ? resultMessages(output).join("\n\n")
          : info.status === "error"
            ? (info.error ?? "Command failed")
            : "Cancelled"
        yield* sessions.synthetic({
          ...(info.notificationID ? { id: info.notificationID } : {}),
          sessionID,
          description: command,
          ...ShellResult.notification({
            jobID: id,
            shellID,
            command,
            state: info.status,
            text,
            output,
          }),
        })
        if (info.notificationID) yield* jobs.completeBackground(info.notificationID)
      },
      Effect.forkIn(scope, { startImmediately: true }),
    )

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: description(undefined, tmp),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              // ACF: CP-ocp-117. `attach: true` is the command's own opt-in; no global switch gates it.
              const attached = Option.isSome(subagents) && input.attach === true
              const timeout = input.background === true ? (input.timeout ?? 0) : (input.timeout ?? DEFAULT_TIMEOUT_MS)
              let finalTimeout = timeout
              const info = yield* shell.create(
                {
                  command: input.command,
                  cwd: input.workdir,
                  timeout,
                  shell: yield* compatibleShell,
                  metadata: { sessionID: context.sessionID },
                  agentTemp: true,
                  source: {
                    type: "tool",
                    sessionID: context.sessionID,
                    messageID: context.messageID,
                    callID: context.id,
                  },
                },
                (invocation) =>
                  Effect.gen(function* () {
                    invocation.env.AGENT = "1"
                    invocation.env.OPENCODE = "1"
                    invocation.env.AI_AGENT ||= "opencode"
                    invocation.env.OPENCODE_SESSION_ID = context.sessionID
                    invocation.env.OPENCODE_TOOL_CALL_ID = context.id
                    // ACF: CP-int-015. Only the running service's own registration path; never a client-supplied one.
                    if (serviceFile.file === undefined) delete invocation.env[ServiceFile.ENV]
                    else invocation.env[ServiceFile.ENV] = serviceFile.file
                    finalTimeout = yield* prepare(invocation, context)
                  }),
              )
              yield* context.progress({ shellID: info.id })

              const settled = yield* Deferred.make<Output>()
              const run = Effect.gen(function* () {
                const result = yield* shell.result(info)
                if (!result.capture) return yield* new Shell.NotFoundError({ id: info.id })
                const output = ShellResult.output(result)
                return {
                  ...output,
                  output: output.timeout
                    ? `${output.output}\n\nCommand exceeded timeout of ${finalTimeout} ms. Retry with a larger timeout if the command is expected to take longer.`
                    : output.output,
                  status: "completed" as const,
                }
              }).pipe(
                Effect.tap((output) => Deferred.succeed(settled, output)),
                Effect.map((output) => resultMessages(output).join("\n\n")),
                Effect.onInterrupt(() => shell.remove(info.id).pipe(Effect.ignore)),
              )
              const recovery = {
                kind: "shell" as const,
                sessionID: context.sessionID,
                shellID: info.id,
                command: info.command,
                ...(attached ? { attach: true as const } : {}),
              }
              const job = yield* jobs.start({
                // CodeMode children share a tool-call ID, but each shell must own its job.
                id: info.id,
                type: name,
                title: info.command,
                metadata: { sessionID: context.sessionID, shellID: info.id },
                recovery,
                run,
              })

              const handoff = Deferred.makeUnsafe<boolean>()
              let inline = false
              return yield* Effect.gen(function* () {
                if (
                  attached &&
                  Option.isSome(subagents) &&
                  !(yield* subagents.value
                    .command({
                      id: job.id,
                      generation: job.generation!,
                      recovery,
                      handoff,
                      notice: (current) =>
                        Effect.gen(function* () {
                          if (current.status === "running") return yield* Effect.die("Unsettled attached command")
                          const output = current.status === "completed" ? yield* Deferred.await(settled) : undefined
                          return ShellResult.notification({
                            jobID: job.id,
                            shellID: info.id,
                            command: info.command,
                            state: current.status,
                            text: output
                              ? resultMessages(output).join("\n\n")
                              : current.status === "error"
                                ? (current.error ?? "Command failed")
                                : "Cancelled",
                            output,
                          })
                        }),
                    })
                    .pipe(
                      Effect.onError(() => jobs.cancel(job.id, { generation: job.generation }).pipe(Effect.ignore)),
                    ))
                ) {
                  yield* jobs.cancel(job.id, { generation: job.generation })
                  return yield* Effect.fail(new Error("Cannot start an attached command while its session is stopping"))
                }
                if (input.background === true) {
                  const receipt = yield* jobs.background(job.id)
                  if (!attached) yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
                  // Only a subagent invocation (the hold's own test) that declined an offered attach gets the note.
                  const subagent = attached || Option.isNone(subagents) ? undefined : yield* jobs.get(context.sessionID)
                  const unattached = subagent?.type === "subagent" && subagent.status === "running"
                  return toolResult(
                    backgroundResult(info.id, info.file),
                    attached ? receipt?.notificationID : undefined,
                    unattached ? UNATTACHED_INSTRUCTION : undefined,
                  )
                }
                const result = yield* jobs
                  .block({ id: job.id, sessionID: context.sessionID })
                  .pipe(Effect.onInterrupt(() => jobs.cancel(job.id).pipe(Effect.ignore)))
                if (result?.type === "backgrounded") {
                  yield* shell.timeout(info.id, 0)
                  if (!attached) yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
                  return toolResult(
                    backgroundResult(info.id, info.file),
                    attached ? result.info.notificationID : undefined,
                  )
                }
                if (result?.info.status === "error")
                  return yield* Effect.fail(new Error(result.info.error ?? "Command failed"))
                if (result?.info.status === "cancelled") return yield* Effect.fail(new Error("Command cancelled"))
                const output = yield* Deferred.await(settled)
                inline = true
                return toolResult(output)
              }).pipe(Effect.ensuring(Effect.suspend(() => Deferred.succeed(handoff, inline))))
            }).pipe(
              Effect.mapError(
                (error) => new ToolFailure({ message: `Unable to execute command: ${input.command}`, error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const entries = yield* config.entries()
        if (Option.isNone(subagents)) {
          const properties = { ...(tool.input.properties as Record<string, unknown>) }
          delete properties.attach
          tool.input = { ...tool.input, properties }
        }
        const work = tmp === undefined ? undefined : yield* WorkDir.resolve(entries, global)
        tool.description = description(ShellSelect.name(yield* compatibleShell), tmp, work)
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
