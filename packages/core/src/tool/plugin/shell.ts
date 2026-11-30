export * as ShellTool from "./shell.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ShellCreateBefore } from "@opencode/plugin/effect/shell"
import type { Shell as ShellSchema } from "@opencode/schema/shell"
import type { Tool } from "@opencode/schema/tool"
import { Cause, Clock, Deferred, Effect, Fiber, Option, Schema, Stream, Struct } from "effect"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { CodeModeTool } from "../../codemode/tool.js"
import { Config } from "../../config.js"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { Job } from "../../job.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { NonNegativeInt } from "../../schema.js"
import { Session } from "../../session.js"
import { AttachedReturn } from "../../session/attached-return.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { Shell } from "../../shell.js"
import { ShellPermissions } from "../../shell/permissions.js"
import { ShellSelect } from "../../shell/select.js"
import { ShellResult } from "../../shell/result.js"
import { Global } from "@opencode/util/global"
import { Location } from "../../location.js"
import { WorkDir } from "../../work-dir.js"
import { toolFailure } from "../runtime.js"

export const name = "shell"
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1_000
const CODE_MODE_TIMEOUT_MS = 10 * 60 * 1_000
// How long a call the user interrupted waits for its stopped command to exit before settling with the output so far.
const INTERRUPT_WAIT = "500 millis"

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
const description = (shell?: string, codeMode = false, tmp?: string, work?: string) =>
  [
    "Execute a shell command and return its output.",
    ...(shell ? [`Commands run on ${OS} using ${shell}.`] : []),
    "Quote file paths containing spaces or special characters.",
    "Prefer dedicated tools over shell commands when possible.",
    ...(tmp && work
      ? [
          `On the host, TEMP, TMP and TMPDIR resolve to ${tmp} unless a plugin overrides them; that folder is for programs' own temporary files. OPENCODE_WORK_DIR is ${work}, the default for your working files.`,
        ]
      : tmp
        ? [`On the host, TEMP, TMP and TMPDIR resolve to ${tmp} unless a plugin overrides them.`]
        : []),
    "When output is large, the full result is saved to a file and a truncated preview is returned.",
    "Rely on automatic truncation unless filtering the output is more useful.",
    "A foreground command still running at its timeout moves to the background, except in a live subagent run or an automation script, where it is stopped.",
    // Code Mode has no background parameter.
    ...(codeMode ? [] : ["Background commands return immediately, and you will be notified when they complete."]),
    "The current session ID is available in the OPENCODE_SESSION_ID environment variable.",
  ].join(" ")

const timeoutInput = (foreground: number) =>
  Schema.optionalKey(NonNegativeInt).annotate({
    description: `Optional timeout in milliseconds (default ${foreground} for foreground commands). At the deadline, background commands and commands in a live subagent run or an automation script are stopped; other foreground commands move to the background. Zero uses the default for other foreground commands and sets no deadline for background commands or commands in a live subagent run.`,
  })

export const Input = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  workdir: Schema.optionalKey(Schema.String).annotate({
    description:
      "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.",
  }),
  timeout: timeoutInput(DEFAULT_TIMEOUT_MS),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes. DO NOT poll for completion.",
  }),
  attach: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "With background: keep this command attached until its result arrives. In a subagent invocation, ending your response before then is a yield and does not return to your caller; a top-level session is not held. For a command that ends on its own, attach when your caller needs its result or exit, or you need it before you finish; without attach, your response can return to your caller before the result arrives. Do not attach a server or watcher: it would hold a subagent until stopped.",
  }),
})

const CodeModeInput = Schema.Struct({
  ...Struct.omit(Input.fields, ["background", "attach"]),
  timeout: timeoutInput(CODE_MODE_TIMEOUT_MS),
})

const StructuredOutput = Schema.Struct({
  shellID: Schema.optionalKey(Schema.String).annotate({
    description:
      "Present only while the command is still running in the background. You will be notified when it exits. A result without shellID is final.",
  }),
  exitCode: Schema.NullOr(Schema.Number).annotate({
    description:
      "The exit code once the command has exited: 0 means success. null while it is still running, or when a signal ended it.",
  }),
  signal: Schema.optionalKey(Schema.String).annotate({ description: "The signal that ended the command, if any" }),
  killed: Schema.optionalKey(Schema.String).annotate({
    description:
      "Why the command ended without an exit code, when the reason is known: the machine's worker restarted or lost the process, or the local process daemon stopped",
  }),
  outputPath: Schema.optionalKey(Schema.String).annotate({
    description: "File with the full output, when output was truncated or the command is running in the background",
  }),
  pid: Schema.optionalKey(NonNegativeInt).annotate({
    description: "Process ID while the command is running in the background",
  }),
  wallTimeSeconds: Schema.Number.annotate({ description: "Seconds since the command started" }),
  output: Schema.String.annotate({
    description:
      "Combined stdout and stderr as one string; there are no separate stdout or stderr fields. While shellID is present it is a notice instead, and the output streams to outputPath.",
  }),
})

type Output = ReturnType<typeof ShellResult.output> & {
  status: "completed" | "running"
  wallTimeSeconds: number
  outputPath?: string
  shellID?: string
  pid?: number
}

const resultMessages = (output: Output, timeout?: number, note?: string) => {
  const notice =
    output.status === "running"
      ? note
        ? `${BACKGROUND_INSTRUCTION} ${note}`
        : BACKGROUND_INSTRUCTION
      : [ShellResult.notice(output, timeout), note].filter(Boolean).join("\n")
  return [...(output.output ? [output.output] : []), ...(notice ? [notice] : [])]
}

const toolResult = (output: Output, timeout?: number, notificationID?: SessionMessage.ID, note?: string) => {
  return {
    output: {
      ...Struct.omit(output, ["exit", "status", "truncated", "timeout"]),
      exitCode: output.exit ?? null,
    },
    content: resultMessages(output, timeout, notificationID !== undefined ? ATTACHED_INSTRUCTION : note).map(
      (text) => ({
        type: "text" as const,
        text,
      }),
    ),
    metadata: {
      status: output.status,
      ...ShellResult.metadata(output),
      ...(output.shellID !== undefined ? { shellID: output.shellID } : {}),
      ...(notificationID === undefined ? {} : { attach: true, notificationID }),
      ...(output.pid !== undefined ? { pid: output.pid } : {}),
    },
  }
}

const wallTimeSeconds = (time: ShellSchema.Time, end: number) => Math.max(0, end - time.started) / 1_000

const backgroundText = (info: ShellSchema.Info, timeout?: number) =>
  [
    `Command moved to the background (shell ID: ${info.id}).`,
    ...(info.pid === undefined ? [] : [`PID: ${info.pid}`]),
    `Output is streaming to: ${info.file}`,
    ...(timeout === undefined
      ? []
      : [
          "",
          `The command did not finish within its timeout of ${timeout / 1_000} seconds and was moved to the background. Do not start another copy while it is running.`,
        ]),
  ].join("\n")

const backgroundResult = (info: ShellSchema.Info, now: number, timeout?: number) => ({
  output: backgroundText(info, timeout),
  wallTimeSeconds: wallTimeSeconds(info.time, now),
  shellID: info.id,
  outputPath: info.file,
  ...(info.pid === undefined ? {} : { pid: info.pid }),
  truncated: false,
  status: "running" as const,
})

// Tells the session how a background command ended, once its job settles.
const notify = Effect.fnUntraced(function* (
  sessions: Pick<Session.Interface, "synthetic">,
  jobs: Job.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly id: string
    readonly shellID: string
    readonly command: string
    readonly settled: Deferred.Deferred<Output>
  },
) {
  const info = (yield* jobs.wait({ id: input.id })).info
  if (!info || info.status === "running") return
  const output = info.status === "completed" ? yield* Deferred.await(input.settled) : undefined
  const text = output ? (info.output ?? "") : info.status === "error" ? (info.error ?? "Command failed") : "Cancelled"
  // A session deleted while its command ran has no one left to tell.
  yield* sessions
    .synthetic({
      ...(info.notificationID ? { id: info.notificationID } : {}),
      sessionID: input.sessionID,
      description: input.command,
      ...ShellResult.notification({
        jobID: input.id,
        shellID: input.shellID,
        command: input.command,
        state: info.status,
        text,
        output,
      }),
    })
    .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
  if (info.notificationID) yield* jobs.completeBackground(info.notificationID)
})

// Waits for the command to end and reads what it printed.
const finished = Effect.fnUntraced(function* (shell: Shell.Interface, info: ShellSchema.Info) {
  const result = yield* shell.result(info)
  if (!result.capture) return yield* new Shell.NotFoundError({ id: info.id })
  const completed = result.info.time.completed ?? (yield* Clock.currentTimeMillis)
  return {
    ...ShellResult.output(result),
    status: "completed" as const,
    wallTimeSeconds: wallTimeSeconds(result.info.time, completed),
    ...(result.capture.truncated ? { outputPath: result.info.file } : {}),
  }
})

// The job that waits on a command for its call (or its session, once backgrounded).
const startJob = Effect.fnUntraced(function* (
  jobs: Job.Interface,
  shell: Shell.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly info: ShellSchema.Info
    readonly background?: boolean
    readonly notificationID?: SessionMessage.ID
    readonly timeout?: () => number
    readonly attach?: boolean
  },
) {
  const info = input.info
  const settled = yield* Deferred.make<Output>()
  const recovery = {
    kind: "shell" as const,
    sessionID: input.sessionID,
    shellID: info.id,
    command: info.command,
    // ACF: durable debt for explicit attach, independent of whether the process is daemon-backed.
    ...(input.attach ? { attach: true as const } : {}),
  }
  const job = yield* jobs.start({
    // CodeMode children share a tool-call ID, but each shell must own its job.
    id: info.id,
    type: name,
    title: info.command,
    metadata: { sessionID: input.sessionID, shellID: info.id },
    recovery,
    ...(input.notificationID ? { notificationID: input.notificationID } : {}),
    background: input.background,
    run: finished(shell, info).pipe(
      Effect.tap((output) => Deferred.succeed(settled, output)),
      Effect.map((output) => resultMessages(output, input.timeout?.()).join("\n\n")),
      // Interrupting the job (its registry closing) stops the command too, unless the server is handing its daemon
      // over: then the command keeps running for the next server.
      Effect.onInterrupt(() =>
        shell.handoffPrepared() ? Effect.void : shell.stop(info.id, "killed").pipe(Effect.ignore, Effect.asVoid),
      ),
    ),
    // Cancelling the job stops the command, keeping it and its output file.
    cancel: shell.stop(info.id, "killed").pipe(Effect.ignore, Effect.asVoid),
  })
  return { job, settled, recovery }
})

/** The tool result of a call whose command moved to the background. */
export const backgroundToolResult = (info: ShellSchema.Info) => {
  // Narrowed to what a backgrounded command reports, so it can be published as is.
  const metadata = {
    shellID: info.id,
    status: "running" as const,
    truncated: false,
    ...(info.pid === undefined ? {} : { pid: info.pid }),
  }
  return {
    content: [backgroundText(info), BACKGROUND_INSTRUCTION].map((text) => ({
      type: "text" as const,
      text,
    })),
    metadata,
  }
}

/**
 * Watches a command taken over from a previous server as a background job of its session, and notifies the
 * session when it finishes, as for a command the model ran in the background. A finished command's notice is
 * admitted before this returns.
 */
export const reattach = Effect.fnUntraced(function* (input: {
  readonly shell: Shell.Interface
  readonly jobs: Job.Interface
  readonly sessions: Pick<Session.Interface, "synthetic">
  readonly sessionID: SessionSchema.ID
  readonly info: ShellSchema.Info
  // The job's existing durable row, if the previous server had backgrounded it.
  readonly notificationID?: SessionMessage.ID
}) {
  const { job, settled } = yield* startJob(input.jobs, input.shell, { ...input, background: true })
  const notifying = notify(input.sessions, input.jobs, {
    sessionID: input.sessionID,
    id: job.id,
    shellID: input.info.id,
    command: input.info.command,
    settled,
  })
  const current = yield* input.shell.get(input.info.id).pipe(Effect.option)
  if (Option.isSome(current) && current.value.status !== "running")
    return yield* notifying.pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to report a recovered shell command", { id: input.info.id, error }),
      ),
    )
  yield* input.shell.watch(notifying)
})

export const Plugin = {
  id: "opencode.tool.shell",
  effect: Effect.fn("ShellTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const jobs = yield* Job.Service
    const subagents = yield* Effect.serviceOption(SubagentJob.Service)
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const currentWorkingDirectory = yield* Environment.workingDirectoryResolver
    const shell = yield* Shell.Service
    const shellSelect = yield* ShellSelect.Service
    const compatibleShell = shellSelect.resolve({ priority: "compat" })
    const config = yield* Config.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const tmp = location.workspaceID === undefined && global.systemTmp !== undefined ? global.tmp : undefined
    const flags = yield* Flag.Service

    const prepare = Effect.fn("ShellTool.prepare")(function* (
      invocation: ShellCreateBefore,
      context: Tool.Context,
      requested: { readonly cwd: string; readonly target: FileAccess.Target },
    ) {
      const workingDirectory = yield* currentWorkingDirectory
      // Resolved before the hooks ran; only a hook that moved the working directory needs it resolved again. It always
      // resolves from a base, so a moved path is a plain path on the machine the command was asked for.
      const target =
        invocation.cwd === requested.cwd
          ? requested.target
          : yield* access.resolve({
              path: invocation.cwd,
              base:
                requested.target.environment.id === workingDirectory.environment.id
                  ? workingDirectory
                  : requested.target,
              kind: "directory",
            })
      invocation.cwd = target.absolute
      const timeout = invocation.timeout
      // ACF: authorize the post-hook command, environment and already-resolved target before spawning.
      yield* ShellPermissions.authorize(access, {
        command: invocation.command,
        program: invocation.shell,
        target,
        env: invocation.env,
        context,
        policy: Effect.gen(function* () {
          const session = yield* sessions.get(context.sessionID)
          const agent = yield* agents.resolve(context.agent)
          return Permission.Policy.fromRules(agent?.permissions ?? [], session.permissions ?? [])
        }),
      }).pipe(Effect.provideService(Permission.Service, permission))
      // Approval can outlive the directory, so validate immediately before spawning.
      const workdir = yield* Environment.typeFollowing(target.environment.files, target.absolute).pipe(
        Effect.catchTag("Environment.NotFound", () =>
          Effect.fail(
            new Error(
              target.machine === undefined
                ? `Working directory does not exist: ${target.absolute}`
                : `Working directory does not exist on ${target.machine}: ${target.absolute}`,
            ),
          ),
        ),
      )
      if (workdir !== "directory")
        return yield* Effect.fail(new Error(`Working directory is not a directory: ${target.absolute}`))
      return timeout
    })

    // Not in this Location's scope: a daemon command outlives a Location that closes while the server runs, and
    // its session must still hear how it ended.
    const notifyWhenDone = (
      sessionID: SessionSchema.ID,
      id: string,
      shellID: string,
      command: string,
      settled: Deferred.Deferred<Output>,
    ) => shell.watch(notify(sessions, jobs, { sessionID, id, shellID, command, settled }))

    // Stops the command of a call the user asked to stop, and fails the call with the output so far. The command
    // stays observable, output file included.
    const cancelled = Effect.fnUntraced(function* (info: ShellSchema.Info, jobID: string) {
      yield* shell.stop(info.id, "killed").pipe(Effect.ignore)
      // The stop escalates to SIGKILL on its own; the session does not wait for that to settle the call.
      const result = yield* shell.result(info, { wait: INTERRUPT_WAIT })
      // The stopped job settles from the same exit; this only releases it.
      yield* jobs.cancel(jobID)
      const stopped = ShellResult.interrupted(result)
      return yield* new ToolFailure({
        message: stopped.message,
        // The notice ends the message; renderers show what precedes it as the output, like a finished call's.
        metadata: {
          interrupted: true,
          truncated: result.capture?.truncated ?? false,
          shellID: info.id,
          notice: stopped.notice,
        },
      })
    })

    // The descriptions name the selected shell, so they're rebuilt whenever it changes.
    const bus = yield* Bus.Service
    yield* bus.subscribe(ShellSelect.Event.Updated).pipe(
      Stream.runForEach(() => ctx.tool.reload()),
      Effect.forkScoped({ startImmediately: true }),
    )
    const runSync = Effect.runSyncWith(yield* Effect.context())
    yield* ctx.tool
      .transform((editor) => {
        // Named in both the direct and the Code Mode description, so a model knows the shell either way.
        const shellName = ShellSelect.name(runSync(compatibleShell))
        editor.add({
          name,
          // With full_codemode, shell is allowed in Code Mode and pinned so the catalog always lists it.
          options: flags.current().full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description: description(shellName, true),
                  input: CodeModeInput,
                },
              }
            : { codemode: false },
          description: description(shellName, false, tmp),
          input: Input,
          output: StructuredOutput,
          execute: (input, context) => {
            // Code Mode input has no background parameter.
            const background = "background" in input && input.background === true
            // ACF: explicit attach remains available to direct calls, including later user backgrounding.
            const attachment = "attach" in input && input.attach === true ? Option.getOrUndefined(subagents) : undefined
            let finalTimeout = 0
            let resultNote: string | undefined
            // Uninterruptible from spawning to blocking, so an interrupt cannot orphan a started command.
            return Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                // Listens for the user's stop for the whole call, starting before the command does, so a stop always
                // reaches this tool through `cancel` instead of interrupting it, even while the command starts.
                const stopped = yield* Deferred.make<void>()
                const listener = context.cancel
                  ? yield* context.cancel.pipe(
                      Effect.andThen(Deferred.succeed(stopped, undefined)),
                      Effect.interruptible,
                      Effect.forkChild({ startImmediately: true }),
                    )
                  : undefined
                // Raced against the slow work that precedes the command, so a stop then ends the call at once.
                const stoppedBeforeStart = Deferred.await(stopped).pipe(
                  Effect.andThen(
                    Effect.fail(new ToolFailure({ message: "Command interrupted by the user before it started." })),
                  ),
                )
                // An automation's code has nobody to hear how a backgrounded command ends. There a timeout stops the
                // command and fails the call, and the command gets no job the session could move to the background or
                // be told about.
                return yield* Effect.gen(function* () {
                  // ACF: preserve a helper's bounded foreground work. Turning its timeout into detached work could
                  // let the run end before the command does, leaving the caller without the eventual answer.
                  const helper = !context.automation && AttachedReturn.isLiveRun(yield* jobs.get(context.sessionID))
                  const timeoutBackgrounds = !background && !helper && context.automation === undefined
                  const normal = context.codemode ? CODE_MODE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS
                  const timeout = background
                    ? (input.timeout ?? 0)
                    : helper
                      ? (input.timeout ?? normal)
                      : input.timeout || normal
                  finalTimeout = timeout
                  const workingDirectory = yield* currentWorkingDirectory
                  // The same default `Shell.create` gives the hooks, so `prepare` can tell whether one moved it.
                  const cwd = input.workdir ?? workingDirectory.absolute
                  const target = yield* restore(
                    Effect.raceFirst(
                      access.resolve({
                        path: cwd,
                        base: input.workdir === undefined ? workingDirectory : undefined,
                        kind: "directory",
                      }),
                      stoppedBeforeStart,
                    ),
                  )
                  const info = yield* shell.create(
                    {
                      command: input.command,
                      cwd,
                      // The environment a command runs in is settled from the requested working directory, before
                      // hooks run. A hook may move the directory; today that cannot change the environment.
                      environment: target.environment,
                      timeout,
                      shell: yield* compatibleShell,
                      // The call in the transcript that started the command, so clients can tell whose it is.
                      metadata: { sessionID: context.sessionID, callID: (yield* CodeModeTool.Parent) ?? context.id },
                      agentTemp: true,
                      // ACF: CP-ocp-097, available to the hook before authorization and spawn.
                      source: {
                        type: "tool",
                        sessionID: context.sessionID,
                        messageID: context.messageID,
                        callID: context.id,
                      },
                      waited: timeoutBackgrounds,
                      toolCall: {
                        sessionID: context.sessionID,
                        assistantMessageID: context.messageID,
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
                        // Asking for permission can take a while; a stop then ends the call before any command starts.
                        finalTimeout = yield* restore(
                          Effect.raceFirst(prepare(invocation, context, { cwd, target }), stoppedBeforeStart),
                        )
                        // A foreground timeout moves the command to the background instead of stopping it.
                        if (timeoutBackgrounds) invocation.timeout = 0
                      }),
                  )
                  yield* context.progress({ shellID: info.id })

                  if (context.automation) {
                    const output = yield* restore(finished(shell, info)).pipe(
                      Effect.onInterrupt(() => shell.stop(info.id, "killed").pipe(Effect.ignore)),
                    )
                    if (output.timeout)
                      return yield* new ToolFailure({ message: resultMessages(output, finalTimeout).join("\n\n") })
                    return toolResult(output, finalTimeout)
                  }

                  const { job, settled, recovery } = yield* startJob(jobs, shell, {
                    sessionID: context.sessionID,
                    info,
                    timeout: () => finalTimeout,
                    attach: attachment !== undefined,
                  })
                  const handoff = Deferred.makeUnsafe<boolean>()
                  let inline = false
                  let notificationID: SessionMessage.ID | undefined
                  const backgrounded = Effect.fnUntraced(function* (record?: SessionMessage.ID) {
                    if (attachment) notificationID = record
                    else {
                      yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
                      if (helper && Option.isSome(subagents)) resultNote = UNATTACHED_INSTRUCTION
                    }
                  })
                  const outcome = yield* Effect.gen(function* () {
                    // ACF: let the attachment owner settle this exact generation once, preserving the inline handoff.
                    if (attachment) {
                      // The process and its job exist now. Restore interruptibility during registration so the
                      // cancellation and handoff finalizers can run even if an observer has already been forked.
                      const registered = yield* restore(
                        attachment.command({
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
                                  ? (current.output ?? "")
                                  : current.status === "error"
                                    ? (current.error ?? "Command failed")
                                    : "Cancelled",
                                output,
                              })
                            }),
                        }),
                      ).pipe(
                        // ACF: as in the blocked wait, a prepared restart owns an interrupted command.
                        // A registration failure still cancels this exact generation.
                        Effect.onError((cause) =>
                          Cause.hasInterruptsOnly(cause) && shell.handoffPrepared()
                            ? Effect.void
                            : jobs.cancel(job.id, { generation: job.generation }).pipe(Effect.ignore),
                        ),
                      )
                      if (!registered) {
                        yield* jobs.cancel(job.id, { generation: job.generation })
                        return yield* Effect.fail(
                          new Error("Cannot start an attached command while its session is stopping"),
                        )
                      }
                    }
                    // Stopped while the command was starting: stop it now.
                    if (yield* Deferred.isDone(stopped)) return yield* cancelled(info, job.id)

                    if (background) {
                      const record = yield* jobs.background(job.id, { generation: job.generation })
                      yield* backgrounded(record?.notificationID)
                      return backgroundResult(info, yield* Clock.currentTimeMillis)
                    }

                    const waiting = jobs.block({ id: job.id, generation: job.generation, sessionID: context.sessionID })
                    const blocked =
                      timeoutBackgrounds && finalTimeout > 0
                        ? waiting.pipe(
                            Effect.timeoutOption(finalTimeout),
                            Effect.flatMap((result) =>
                              Option.isSome(result)
                                ? Effect.succeed(result.value)
                                : jobs
                                    .background(job.id, { generation: job.generation })
                                    .pipe(
                                      Effect.map((info) =>
                                        info ? { type: "backgrounded" as const, info, timedOut: true } : undefined,
                                      ),
                                    ),
                            ),
                          )
                        : waiting
                    // A user's stop arrives through `cancel`. Any interrupt stops the command too, unless the server is
                    // handing its daemon over: then the command and its job keep running, and the next server takes the
                    // call over and moves the command to the background.
                    const waited = yield* restore(
                      Effect.raceFirst(
                        blocked.pipe(Effect.map((result) => ({ type: "settled" as const, result }))),
                        Deferred.await(stopped).pipe(Effect.as({ type: "cancelled" as const })),
                      ),
                    ).pipe(
                      Effect.onInterrupt(() =>
                        shell.handoffPrepared()
                          ? Effect.void
                          : jobs.cancel(job.id, { generation: job.generation }).pipe(Effect.ignore),
                      ),
                    )
                    if (waited.type === "cancelled") return yield* cancelled(info, job.id)
                    const result = waited.result
                    if (result?.type === "backgrounded") {
                      yield* shell.timeout(info.id, 0)
                      const elapsed = "timedOut" in result ? finalTimeout : undefined
                      finalTimeout = 0
                      yield* backgrounded(result.info.notificationID)
                      return backgroundResult(info, yield* Clock.currentTimeMillis, elapsed)
                    }
                    if (result?.info.status === "error")
                      return yield* Effect.fail(new Error(result.info.error ?? "Command failed"))
                    if (result?.info.status === "cancelled") return yield* Effect.fail(new Error("Command cancelled"))

                    const output = yield* Deferred.await(settled)
                    inline = true
                    if (helper && output.timeout)
                      resultNote =
                        "The command was stopped in this live subagent run; it did not move to the background. Choose a longer timeout, or use the direct shell tool with background: true, attach: true for a finite command when your caller needs its result."
                    return output
                  }).pipe(Effect.ensuring(Effect.suspend(() => Deferred.succeed(handoff, inline))))
                  return toolResult(outcome, finalTimeout, notificationID, resultNote)
                }).pipe(Effect.ensuring(listener ? Fiber.interrupt(listener) : Effect.void))
              }),
            ).pipe(
              // Shell spans, including the job that waits for a backgrounded command, name the call that started them.
              Effect.annotateSpans({
                "gen_ai.tool.call.id": context.id,
                ...(background ? { "opencode.shell.background": true } : {}),
              }),
              Effect.mapError(toolFailure(`Unable to execute command: ${input.command}`)),
            )
          },
        })
      })
      .pipe(Effect.orDie)

    // ACF: bind Work/Temp guidance to this Location's current config, and expose attach only with its owner.
    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        if (Option.isNone(subagents)) {
          const properties = { ...(tool.input.properties as Record<string, unknown>) }
          delete properties.attach
          tool.input = { ...tool.input, properties }
        }
        const work = tmp === undefined ? undefined : yield* WorkDir.resolve(yield* config.entries(), global)
        tool.description = description(ShellSelect.name(yield* compatibleShell), false, tmp, work)
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
