export * as AutomationTools from "./automation.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { At, Cron, Every, PromptActionInput } from "@opencode/schema/automation"
import { optional } from "@opencode/schema/schema"
import { DateTime, Effect, Option, Schema } from "effect"
import { Automation } from "../../automation.js"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { Permission } from "../../permission.js"
import PROMPT_AUTOMATION from "../../plugin/command/automation.txt"
import { Session } from "../../session.js"
import type { SessionSchema } from "../../session/schema.js"

// ACF: model-facing creation advertises only the kinds the service can run. The API keeps upstream's input
// variants so the service can explain refusals and existing rows can still be read and managed.
const ScheduledPrompt = Schema.Struct({
  name: Automation.Request.fields.name,
  trigger: Schema.Union([At, Every, Cron]).annotate({
    description:
      'When it runs: { type: "at", at: "in 20 minutes" | "2026-10-27T09:00" }, { type: "every", every: "1 hour" } or { type: "cron", cron: "0 9 * * 1-5" }, each with an optional tz.',
  }),
  action: Schema.Struct({
    ...PromptActionInput.fields,
    // ACF: keep decoding explicit targets so a disallowed recipient gets the policy refusal, not a silent default.
    to: PromptActionInput.fields.to.annotate({
      description:
        'Where the prompt goes: omit for the calling session. If provided, { session: "ses_..." } must name the calling session.',
    }),
  }).annotate({ description: "What it does: send a prompt to the calling session." }),
  expires: Automation.Request.fields.expires,
})

/** An automation as the model reads it, with times in the automation's own zone. */
export const View = Schema.Struct({
  id: Automation.ID,
  name: Schema.String,
  trigger: Automation.Trigger,
  tz: Schema.String,
  status: Automation.Status,
  nextDueAt: Schema.String.pipe(optional),
  expires: Schema.String.pipe(optional),
  runCount: Schema.Number,
  lastRunAt: Schema.String.pipe(optional),
  lastOutcome: Automation.Outcome.pipe(optional),
  action: Automation.Action,
  lastOutput: Schema.String.pipe(optional),
  state: Schema.Json.pipe(optional),
})
export type View = typeof View.Type

const ListOutput = Schema.Struct({
  now: Schema.String.annotate({ description: "The current time, in UTC." }),
  automations: Schema.Array(View),
})

export const IDInput = Schema.Struct({
  id: Automation.ID.annotate({ description: "Automation id from automation.list." }),
})

const RemoveOutput = Schema.Struct({ id: Automation.ID, removed: Schema.Boolean })

const scheduleOnly =
  "Agents can schedule prompts only for their own session. To schedule one for another session, ask the user; they can run /automation in that session."
const manageOnly =
  "Agents can pause or delete scheduled prompts only for their own session. For a prompt in another session, ask the user; they can run /automation in that session."

// ACF: scheduling is not cross-session send authority (CR-08).
const requireCallingSession = (
  to: Automation.Target | undefined,
  sessionID: SessionSchema.ID,
  reason = scheduleOnly,
): Effect.Effect<void, Automation.InvalidError> =>
  to?.session === sessionID && to.subagent === undefined
    ? Effect.void
    : Effect.fail(new Automation.InvalidError({ reason }))

export const Plugin = {
  id: "opencode.tool.automation",
  effect: Effect.fn("AutomationTools.Plugin")(function* (ctx: Context) {
    const config = yield* Config.Service
    const automations = yield* Automation.Service
    const sessions = yield* Session.Service
    // Internal plugins are not re-run on config changes, so reload the tools and the command instead.
    const loaded = yield* ConfigEntryObserver.observe(
      config,
      ctx.event,
      Effect.andThen(ctx.tool.reload(), ctx.command.reload()),
      (entries) => Config.latest(entries, "automations") ?? Automation.DEFAULT_ENABLED,
    )
    const enabled = () => Config.latest(loaded.entries, "automations") ?? Automation.DEFAULT_ENABLED

    // A request keeps the tools it started with after config reloads, so each call rechecks config where the
    // calling Session lives, and returns that Session for scoping.
    const caller = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const session = yield* sessions.get(sessionID)
        const on = yield* automations
          .enabled(session.location.directory)
          .pipe(Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(false)))
        if (!on) return yield* new Automation.DisabledError()
        return session
      })
    // Tools act only on automations in the calling Session's project.
    const owned = (id: Automation.ID, sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const session = yield* caller(sessionID)
        return yield* automations.get(id, { projectID: session.projectID })
      })
    // ACF: pause/delete require the stored prompt recipient, not the creator. Jobs without a recipient stay listable.
    const manageable = (id: Automation.ID, sessionID: SessionSchema.ID) =>
      owned(id, sessionID).pipe(
        Effect.tap((info) =>
          requireCallingSession(info.action.type === "prompt" ? info.action.to : undefined, sessionID, manageOnly),
        ),
      )
    const failure = (error: { readonly message: string }) => new ToolFailure({ message: error.message, error })

    yield* ctx.tool
      .transform((editor) => {
        if (!enabled()) return
        editor.namespace({
          name: "automation",
          description:
            "Schedule prompts once or on a recurring timer. Use them to set a reminder or return to work later, instead of waiting, sleeping or polling. Each run starts or steers an ordinary agent turn; its tools still follow the normal permission rules.",
        })
        editor.add({
          name: "create",
          description:
            "Schedule a prompt for this session, once at a set time or after a delay, or repeatedly on an interval or cron schedule.",
          input: ScheduledPrompt,
          output: View,
          options: { namespace: "automation", codemode: true },
          execute: (input, context) =>
            requireCallingSession(input.action.to ?? { session: context.sessionID }, context.sessionID).pipe(
              Effect.andThen(() =>
                automations.create({ ...input, sessionID: context.sessionID }, Permission.invocation(context)),
              ),
              Effect.map(changed("Created")),
              Effect.mapError(failure),
            ),
        })
        editor.add({
          name: "list",
          description: "List this project's automations with their status and next run, and the current time.",
          input: Schema.Struct({}),
          output: ListOutput,
          options: { namespace: "automation", codemode: true },
          execute: (_, context) =>
            Effect.gen(function* () {
              const session = yield* caller(context.sessionID)
              const now = DateTime.formatIso(yield* DateTime.now)
              const list = (yield* automations.list({ projectID: session.projectID })).map(toView)
              return {
                output: { now, automations: list },
                content: [`Now: ${now}`, ...(list.length === 0 ? ["No automations."] : list.map(summary))].join("\n"),
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "pause",
          description:
            "Pause a scheduled prompt for this session. It keeps its settings and does not run until resumed.",
          input: IDInput,
          output: View,
          options: { namespace: "automation", codemode: true },
          execute: (input, context) =>
            manageable(input.id, context.sessionID).pipe(
              Effect.andThen(() => automations.pause(input.id)),
              Effect.map(changed("Paused")),
              Effect.mapError(failure),
            ),
        })
        editor.add({
          name: "resume",
          description:
            "Resume a paused prompt scheduled for this session. A missed `at` runs once unless it expired; repeating timers resume at their next slot.",
          input: IDInput,
          output: View,
          options: { namespace: "automation", codemode: true },
          execute: (input, context) =>
            owned(input.id, context.sessionID).pipe(
              // ACF: authorize against the persisted recipient, not the creator. The operator API has no such gate.
              Effect.tap((info) =>
                info.action.type === "prompt" ? requireCallingSession(info.action.to, context.sessionID) : Effect.void,
              ),
              Effect.andThen(() => automations.resume(input.id)),
              Effect.map(changed("Resumed")),
              Effect.mapError(failure),
            ),
        })
        editor.add({
          name: "delete",
          description: "Permanently delete a scheduled prompt for this session.",
          input: IDInput,
          output: RemoveOutput,
          options: { namespace: "automation", codemode: true },
          execute: (input, context) =>
            manageable(input.id, context.sessionID).pipe(
              Effect.andThen(() => automations.remove(input.id)),
              Effect.as({ output: { id: input.id, removed: true }, content: `Deleted automation ${input.id}.` }),
              Effect.mapError(failure),
            ),
        })
      })
      .pipe(Effect.orDie)

    yield* ctx.command.transform((editor) => {
      if (!enabled()) return
      editor.add({
        name: "automation",
        description: "list this project's automations, or schedule, pause, resume and delete prompts for this session",
        execute: (input) =>
          ctx.session
            .prompt({
              ...input.prompt,
              sessionID: input.sessionID,
              text: PROMPT_AUTOMATION.replaceAll("$ARGUMENTS", () => input.prompt.text.trim()),
              delivery: input.delivery,
            })
            .pipe(Effect.asVoid),
      })
    })
  }),
}

/** What a tool returns for the automation it created, paused or resumed. */
function changed(verb: string) {
  return (info: Automation.Info) => {
    const view = toView(info)
    return { output: view, content: `${verb}: ${summary(view)}` }
  }
}

/** One line per automation, for models that read tool content rather than output (Code Mode off). */
function summary(view: View) {
  const trigger =
    view.trigger.type === "at"
      ? `at ${view.trigger.at}`
      : view.trigger.type === "every"
        ? `every ${view.trigger.every}`
        : view.trigger.type === "cron"
          ? `cron "${view.trigger.cron}"`
          : `on ${view.trigger.server} ${view.trigger.event}`
  const action =
    view.action.type === "prompt"
      ? `prompt ${view.action.to.session ?? `subagent ${view.action.to.subagent}`}: ${JSON.stringify(clip(view.action.prompt))}`
      : view.action.type === "shell"
        ? `shell: ${JSON.stringify(clip(view.action.command))}`
        : `code: ${JSON.stringify(
            clip(
              view.action.code
                .split("\n")
                .find((line) => line.trim() !== "")
                ?.trim() ?? "",
            ),
          )}`
  return [
    `${view.id} "${view.name}": ${trigger} (${view.tz})`,
    view.status,
    view.nextDueAt && `next ${view.nextDueAt}`,
    view.expires && `expires ${view.expires}`,
    action,
    view.lastOutput && `output: ${JSON.stringify(clip(view.lastOutput))}`,
  ]
    .filter(Boolean)
    .join(", ")
}

function clip(text: string) {
  return text.length > 80 ? `${text.slice(0, 79)}…` : text
}

function toView(info: Automation.Info): View {
  const local = (time: DateTime.Utc | undefined) => {
    if (time === undefined) return undefined
    return Option.match(DateTime.zoneMakeNamed(info.tz), {
      onNone: () => DateTime.formatIso(time),
      onSome: (zone) => DateTime.formatIsoOffset(DateTime.setZone(time, zone)),
    })
  }
  return {
    id: info.id,
    name: info.name,
    trigger: info.trigger,
    tz: info.tz,
    action: info.action,
    status: info.status,
    nextDueAt: local(info.nextDueAt),
    expires: local(info.expires),
    runCount: info.runCount,
    lastRunAt: local(info.lastRunAt),
    lastOutcome: info.lastOutcome,
    lastOutput: info.lastOutput,
    state: info.state,
  }
}
