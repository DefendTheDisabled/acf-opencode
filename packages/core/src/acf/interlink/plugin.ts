export * as AcfInterlinkPlugin from "./plugin.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Tool as ToolSchema } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Permission } from "../../permission.js"
import type { SessionSchema } from "../../session/schema.js"
import type { Tool } from "../../tool.js"
import { InterlinkIdentity } from "./identity.js"
import { AcfInterlink } from "./service.js"
import { InterlinkStatus } from "./status.js"
import { InterlinkText } from "./text.js"

// CP-ocp-103 §2.1–§2.2: Interlink's Location hooks. They hold no state; a Location reloads them on its own. When the
// service is disabled (any entrypoint but the managed venue, or a home without `experimental.interlink.enabled`) this
// plugin registers nothing at all.

export const Input = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literals(["message", "task", "return"])).annotate({
    description: InterlinkText.field.kind,
  }),
  sessionID: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.sessionID }),
  target_project: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.target_project }),
  agent: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.agent }),
  model_profile: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.model_profile }),
  model: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.model }),
  task: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.task }),
  prompt: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.prompt }),
  delivery: Schema.optionalKey(Schema.Literals(["steer", "queue"])).annotate({
    description: InterlinkText.field.delivery,
  }),
  description: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.description }),
  cancel: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.cancel }),
})
export type Input = typeof Input.Type

export const StatusInput = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literals(["session", "active", "task", "report"])).annotate({
    description: InterlinkText.status.field.mode,
  }),
  sessionIDs: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: InterlinkText.status.field.sessionIDs,
  }),
  project: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.status.field.project }),
  task: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.status.field.task }),
})
export type StatusInput = typeof StatusInput.Type

const fail = (message: string) => Effect.fail(new ToolSchema.Error({ message }))
const refused = (error: AcfInterlink.Refused) => fail(error.message)
const creation = ["target_project", "agent", "model_profile", "model"] as const

export const Plugin = {
  id: "acf.interlink",
  effect: Effect.fn("AcfInterlink.Plugin")(function* (ctx: Context) {
    const service = yield* AcfInterlink.Service
    if (!service.enabled) return
    const agents = yield* Agent.Service
    const permission = yield* Permission.Service

    yield* ctx.permission.defaults([
      { action: InterlinkText.action, resource: "*", effect: "deny" },
      { action: InterlinkText.resetAction, resource: "*", effect: "ask" },
    ])

    const source = (context: Tool.Context): Permission.Source => ({
      type: "tool",
      messageID: context.messageID,
      id: context.id,
    })

    /** Allow-or-Ask without asking: fails only on a configured deny (§2.11 non-asking evaluations). */
    const contactable = (context: Tool.Context, resources: readonly string[]) =>
      permission
        .assertNotDenied({
          sessionID: context.sessionID,
          agent: context.agent,
          action: InterlinkText.action,
          resources: [...resources],
          source: source(context),
        })
        .pipe(
          Effect.as(true),
          Effect.catchTag("Permission.BlockedError", () => Effect.succeed(false)),
          Effect.catchTag("Session.NotFoundError", () => Effect.succeed(false)),
        )

    /**
     * §2.3 send step 1: the invariants on stored sessions, then the bare-agent resource without asking, then the
     * target's own Location (loaded, plugins activated) for its profile and the D-21 check.
     */
    const target = Effect.fnUntraced(function* (context: Tool.Context, recipientID: string, kind: "task" | "message") {
      if (recipientID === context.sessionID) return yield* fail(InterlinkText.refusal.self)
      const recipient = yield* service.session(recipientID as SessionSchema.ID)
      if (recipient === undefined) return yield* fail(InterlinkText.refusal.unknown(recipientID))
      if (recipient.parentID !== undefined) return yield* fail(InterlinkText.refusal.subagentRecipient(recipientID))
      if (
        recipient.agent !== undefined &&
        !(yield* contactable(context, [InterlinkIdentity.resource(recipient.agent)]))
      )
        return yield* fail(InterlinkText.refusal.denied(recipientID))
      const read = yield* service.inspect(recipient).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      if (read.missing) return yield* fail(InterlinkText.refusal.unknownAgent(recipientID, recipient.agent ?? ""))
      if (kind === "task" && !read.reachable) return yield* fail(InterlinkText.refusal.noReturnTool(recipientID))
      const profile = read.identity.profile
      if (profile.state === "unknown")
        return yield* fail(InterlinkText.refusal.profileUnknown(recipientID, profile.reason))
      const resources = InterlinkIdentity.resources(read.identity.agentID ?? "", profile)
      return { recipient, identity: read.identity, resources }
    })

    /** The send's assertion over all its resources, which may ask, then the recheck in the same loaded Location. */
    const authorize = Effect.fnUntraced(function* (
      context: Tool.Context,
      checked: Effect.Success<ReturnType<typeof target>>,
      kind: "task" | "message",
    ) {
      yield* ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        action: InterlinkText.action,
        resources: checked.resources,
        source: source(context),
        metadata: { kind, target: InterlinkIdentity.format(checked.identity) },
      })
      const again = yield* service.inspect(checked.recipient).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      const resources =
        again.identity.profile.state === "unknown"
          ? undefined
          : InterlinkIdentity.resources(again.identity.agentID ?? "", again.identity.profile)
      if (resources === undefined || resources.join("\n") !== checked.resources.join("\n"))
        return yield* fail(InterlinkText.refusal.changed)
      return again.identity
    })

    const result = (input: {
      title: string
      text: string
      sessions: readonly string[]
      receipt?: AcfInterlink.Receipt
    }) => ({
      output: input.text,
      content: input.text,
      metadata: {
        title: input.title,
        acf_interlink: { sessions: [...input.sessions] },
        ...(input.receipt === undefined
          ? {}
          : {
              id: input.receipt.id,
              kind: input.receipt.kind,
              recipient: input.receipt.recipient,
              ...(input.receipt.task === undefined ? {} : { task: input.receipt.task }),
            }),
      },
    })

    const accepted = (receipt: AcfInterlink.Receipt, sender: string, label: string, extra?: string) =>
      result({
        title: `Interlink ${receipt.kind} → ${label}`,
        text: [
          InterlinkText.receipt.accepted(receipt.kind, receipt.id, label),
          ...(extra === undefined ? [] : [extra]),
        ].join("\n"),
        sessions: [sender, receipt.recipient],
        receipt,
      })

    const execute = Effect.fnUntraced(function* (input: Input, context: Tool.Context) {
      const ref = { sessionID: context.sessionID, messageID: context.messageID, callID: context.id }
      // L-076: a re-executed tool call finds the row its first execution wrote, and finishes that admission.
      const earlier = yield* service.byCall(ref)
      if (earlier !== undefined) {
        const receipt = yield* service.resume(earlier)
        return accepted(receipt, context.sessionID, receipt.recipient)
      }
      const caller = yield* service.session(context.sessionID)
      if (caller === undefined) return yield* fail(InterlinkText.refusal.unknown(context.sessionID))
      // §2.9: a mechanism rule, checked before any permission evaluation, whatever the rules say.
      if (caller.parentID !== undefined) return yield* fail(InterlinkText.refusal.subagentSender)
      // P-1: frozen now, before any ask or wait.
      const identity = yield* service.sender(context).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      const sender = { ...ref, identity }

      if (input.cancel !== undefined) {
        const extra = (["kind", "sessionID", "task", "delivery", "description", ...creation] as const).filter(
          (field) => input[field] !== undefined,
        )
        if (extra.length > 0) return yield* fail(InterlinkText.refusal.cancelAlone)
        const receipt = yield* service
          .cancel({ sender, task: input.cancel as AcfInterlink.ID, reason: input.prompt })
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        const text =
          receipt.closed === false
            ? InterlinkText.receipt.alreadyClosed(
                input.cancel,
                (yield* service.row(input.cancel as AcfInterlink.ID))?.state ?? "closed",
              )
            : InterlinkText.receipt.cancelled(input.cancel)
        return result({
          title: `Interlink cancel ${input.cancel}`,
          text,
          sessions: [context.sessionID, receipt.recipient],
          receipt,
        })
      }

      const kind = input.kind ?? "message"
      if (input.prompt === undefined || input.prompt.length === 0) return yield* fail(InterlinkText.refusal.prompt)
      const named = creation.filter((field) => input[field] !== undefined)
      if (kind !== "task" && named.length > 0) return yield* fail(InterlinkText.refusal.taskOnly(named))
      if (input.sessionID !== undefined && named.length > 0)
        return yield* fail(InterlinkText.refusal.creationFields(named))

      if (kind === "return") {
        if (input.task === undefined) return yield* fail(InterlinkText.refusal.returnTask)
        const task = yield* service.row(input.task as AcfInterlink.ID)
        if (task === undefined || task.kind !== "task")
          return yield* fail(InterlinkText.refusal.unknownTask(input.task))
        if (task.recipient_session !== context.sessionID)
          return yield* fail(InterlinkText.refusal.notHolder(input.task))
        if (input.sessionID !== undefined && input.sessionID !== task.sender_session)
          return yield* fail(InterlinkText.refusal.notParty(input.task))
        const closing = yield* service
          .answer({
            sender,
            task: task.id,
            prompt: input.prompt,
            description: input.description,
            delivery: input.delivery,
          })
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        if (closing !== undefined)
          return accepted(closing, context.sessionID, closing.recipient, InterlinkText.receipt.closed(task.id))
        // No closable task: an ordinary counted message citing it, to its caller (§2.3 Return).
        const receipt = yield* service
          .deliver({
            kind: "message",
            sender,
            recipient: task.sender_session!,
            task: task.id,
            prompt: input.prompt,
            description: input.description,
            delivery: input.delivery,
          })
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        return accepted(receipt, context.sessionID, receipt.recipient, InterlinkText.receipt.asMessage(task.id))
      }

      if (kind === "message" && input.task !== undefined) {
        // Authorized by the task: it goes to the task's other party, with no rule check.
        const task = yield* service.row(input.task as AcfInterlink.ID)
        if (task === undefined || task.kind !== "task")
          return yield* fail(InterlinkText.refusal.unknownTask(input.task))
        const isCaller = task.sender_session === context.sessionID
        const isHolder = task.recipient_session === context.sessionID
        if (!isCaller && !isHolder) return yield* fail(InterlinkText.refusal.notParty(input.task))
        const other = isCaller ? task.recipient_session : task.sender_session!
        if (input.sessionID !== undefined && input.sessionID !== other)
          return yield* fail(InterlinkText.refusal.notParty(input.task))
        const party = yield* service.session(other)
        if (party === undefined) return yield* fail(InterlinkText.refusal.recipientGone(other))
        if (party.parentID !== undefined) return yield* fail(InterlinkText.refusal.subagentRecipient(other))
        const receipt = yield* service
          .deliver({
            kind: "message",
            sender,
            recipient: other,
            task: task.id,
            prompt: input.prompt,
            description: input.description,
            delivery: input.delivery,
            followup: isCaller && task.state === "open",
          })
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        return accepted(receipt, context.sessionID, receipt.recipient)
      }

      if (kind === "task" && input.target_project !== undefined) {
        if (input.sessionID !== undefined) return yield* fail(InterlinkText.refusal.target)
        return yield* fail("Starting a new session with target_project is not available yet.")
      }
      if (input.sessionID === undefined) return yield* fail(InterlinkText.refusal.target)

      const checked = yield* target(context, input.sessionID, kind)
      const identityNow = yield* authorize(context, checked, kind)
      const receipt = yield* service
        .deliver({
          kind,
          sender,
          recipient: checked.recipient.id,
          prompt: input.prompt,
          description: input.description,
          delivery: input.delivery,
        })
        .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      return accepted(receipt, context.sessionID, InterlinkIdentity.format(identityNow))
    })

    const status = Effect.fnUntraced(function* (input: StatusInput, context: Tool.Context) {
      const text = yield* InterlinkStatus.render(service, input, {
        sessionID: context.sessionID,
        visible: (session) =>
          session.agent === undefined
            ? Effect.succeed(true)
            : contactable(context, [InterlinkIdentity.resource(session.agent)]),
      })
      return { output: text, content: text, metadata: { title: "session_status" } }
    })

    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: InterlinkText.name,
        options: { permission: InterlinkText.action, codemode: false },
        description: InterlinkText.description,
        input: Input,
        output: Schema.String,
        execute,
      })
      editor.add({
        name: InterlinkText.statusName,
        options: { permission: InterlinkText.action, codemode: false },
        description: InterlinkText.status.description,
        input: StatusInput,
        output: Schema.String,
        execute: status,
      })
    })

    // §2.2 catalog: non-hidden agents of any mode the caller is not denied, with their profile aliases. The caller's
    // rules come from native agent resolution until CP-ocp-102's C-3 integration (identical while no agent has
    // model_permissions).
    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[InterlinkText.name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent)
        if (!selected) return
        const entries = (yield* agents.list())
          .filter(
            (agent) =>
              !agent.hidden &&
              Permission.evaluate(InterlinkText.action, InterlinkIdentity.resource(agent.id), selected.permissions)
                .effect !== "deny",
          )
          .toSorted((a, b) => a.id.localeCompare(b.id))
        tool.description = InterlinkText.withCatalog(
          entries.map((agent) => ({
            id: agent.id,
            description: agent.description,
            profiles: agent.modelProfiles?.map((profile) => profile.alias) ?? [],
          })),
        )
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
