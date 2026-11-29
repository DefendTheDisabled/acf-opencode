export * as AcfInterlinkPlugin from "./plugin.js"

import { Message as LLMMessage } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Tool as ToolSchema } from "@opencode/schema/tool"
import { Cause, Effect, Schema, Scope, Stream } from "effect"
import path from "path"
import type { AcfAgentIdentity } from "@opencode/schema/acf-agent-identity"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { AcfUserTasks } from "@opencode/schema/acf-user-tasks"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { ConfigEntryObserver } from "../../config/plugin/entry-observer.js"
import { FileAccess } from "../../file-access.js"
import { Form } from "../../form.js"
import { Location } from "../../location.js"
import { Model } from "../../model.js"
import { AbsolutePath } from "../../schema.js"
import { Permission } from "../../permission.js"
import { SessionEvent } from "../../session/event.js"
import type { SessionSchema } from "../../session/schema.js"
import type { Tool } from "../../tool.js"
import { QuestionTool } from "../../tool/plugin/question.js"
import { Wildcard } from "../../util/wildcard.js"
import { ProfileAgent } from "../profiles/agent.js"
import { InterlinkConfig } from "./config.js"
import { InterlinkIdentity } from "./identity.js"
import type { InterlinkLimits } from "./limits.js"
import { InterlinkMarker } from "./marker.js"
import { InterlinkPeerGuard } from "./peer/guard.js"
import { InterlinkPeerScope } from "./peer/scope.js"
import { InterlinkReads } from "./reads.js"
import { AcfInterlink } from "./service.js"
import { InterlinkStatus } from "./status.js"
import { InterlinkText } from "./text.js"
import { InterlinkUserTaskWait } from "./user-tasks/wait.js"

// CP-ocp-103 §2.1–§2.2: Interlink's Location hooks. When the service is disabled (any entrypoint but the managed
// venue) this plugin registers nothing at all. In the managed venue its tools and permission defaults exist exactly
// while the Location's `interlink.enabled` is on, following native configuration reloads (LC-M01).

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

/**
 * CP-ocp-121 C5 (14.3): `Input` where this Location's `interlink.user_tasks` is on, with `user` added last and
 * every other field's text unchanged; everywhere else `Input` is registered unchanged (C26).
 */
export const UserInput = Schema.Struct({
  ...Input.fields,
  user: Schema.optionalKey(Schema.Boolean).annotate({ description: InterlinkText.field.user }),
  // CP-ocp-123 4.1: the wait choice and a waiting task's questions, last, so every field before them is unchanged.
  async: Schema.optionalKey(Schema.Boolean).annotate({ description: InterlinkText.field.async }),
  questions: Schema.optionalKey(Schema.Array(AcfUserTasks.Question)).annotate({
    description: InterlinkText.field.questions,
  }),
})
export type UserInput = typeof UserInput.Type

/** CP-ocp-121: the reserved resource a User Task is authorized over; agent resources encode `@` as `%40`. */
const USER = "@user"
/**
 * CP-ocp-121 C6 step 5.2 (§14.3): the fields that address or shape a session send, which a User Task refuses.
 * `description` is its subject, so it is not among them.
 */
const sessionOnly = ["sessionID", "target_project", "agent", "model_profile", "model", "task", "delivery"] as const
/** CP-ocp-123 4.1: the fields that shape a User Task, which a session send refuses (it always returns at once). */
const userOnly = ["async", "questions"] as const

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

/**
 * ACF: CP-ocp-113 (CP 2.15 and 8.10, C-1): the inputs on a home whose enrolment fact is present, declared for the
 * whole boot so repair keeps `service` and the executor decides by K's state. A never-joined home registers the
 * objects above, unchanged.
 */
export const RemoteInput = Schema.Struct({
  ...Input.fields,
  service: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.field.service }),
})
export type RemoteInput = typeof RemoteInput.Type
/**
 * ACF: CP-ocp-113 with CP-ocp-121: where the enrolment fact is present and `interlink.user_tasks` is on, every field
 * of `UserInput` (CP-ocp-123's `async` and `questions` among them), then `service`; each switch alone keeps its own
 * object above. Built from `UserInput`, so a field added there is carried here (K-T-USERREMOTE checks every key).
 */
export const RemoteUserInput = Schema.Struct({
  ...UserInput.fields,
  service: RemoteInput.fields.service,
})
export type RemoteUserInput = typeof RemoteUserInput.Type
export const RemoteStatusInput = Schema.Struct({
  ...StatusInput.fields,
  mode: Schema.optionalKey(Schema.Literals(["session", "active", "task", "report", "peers"])).annotate({
    description: InterlinkText.status.remote.mode,
  }),
  service: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.status.remote.service }),
  return: Schema.optionalKey(Schema.Boolean).annotate({ description: InterlinkText.status.remote.return }),
})
export type RemoteStatusInput = typeof RemoteStatusInput.Type

/** CP-ocp-111 §2.2: a message to the caller's own parent; no kind, recipient, task, cancel or delivery can be given. */
export const ParentInput = Schema.Struct({
  prompt: Schema.String.annotate({ description: InterlinkText.parent.field.prompt }),
  description: Schema.optionalKey(Schema.String).annotate({ description: InterlinkText.parent.field.description }),
})
export type ParentInput = typeof ParentInput.Type

const fail = (message: string) => Effect.fail(new ToolSchema.Error({ message }))
const refused = (error: AcfInterlink.Refused) => fail(error.message)
const creation = ["target_project", "agent", "model_profile", "model"] as const
/** The subagent tool's permission key (`tool/plugin/subagent.ts:18`, registered without its own key). */
const delegation = "subagent"
/**
 * Native's whole-tool rule (`tool.ts:381-384`): a tool is wholly disabled when the last rule matching its action is a
 * deny on resource `*`. Used for `interlink_parent`'s presence and for the delegation check at entry (CP-ocp-111).
 */
const whollyDenied = (action: string, rules: Permission.Ruleset) => {
  const rule = rules.findLast((item) => Wildcard.match(action, item.action))
  return rule?.resource === "*" && rule.effect === "deny"
}

export const Plugin = {
  id: "acf.interlink",
  effect: Effect.fn("AcfInterlink.Plugin")(function* (ctx: Context) {
    const service = yield* AcfInterlink.Service
    if (!service.enabled) return
    const config = yield* Config.Service
    const agents = yield* Agent.Service
    const permission = yield* Permission.Service
    const files = yield* FileAccess.Service
    // CP-ocp-123 4.2: a User Task's wait asks on the Location's Forms, as upstream's question does.
    const forms = yield* Form.Service
    const scope = yield* Scope.Scope

    /**
     * 2.1 (LC-M01): on only where this Location's configuration turns it on, following each native configuration
     * reload as upstream's Schedule switch does (`tool/plugin/schedule.ts`): internal plugins are not re-run on a
     * reload, so the observer reloads the tools, and the tools and the permission defaults exist exactly while the
     * switch is on. As with OpenCode's own configuration switches, that is the whole promise (maintainer, 2026-11-09): each
     * call reads the switches once at entry, before any Interlink or reset ask, as Schedule rechecks its flag on each
     * call (`senderOn`, and the first reads of the other party); a send already past them, waiting on an ask or on a
     * project, may finish.
     */
    const defaults = () =>
      ctx.permission
        .defaults([
          { action: InterlinkText.action, resource: "*", effect: "deny" },
          { action: InterlinkText.resetAction, resource: "*", effect: "ask" },
          // CP-ocp-111: on by default where the subagent tool is; S12 places it (`config/plugin/agent.ts:89-103`).
          { action: InterlinkText.parentAction, resource: "*", effect: "allow" },
        ])
        .pipe(Scope.provide(scope))
    const state = {
      on: false,
      // CP-ocp-121 C26: `interlink.user_tasks`, followed through the same reloads as the switch above.
      userTasks: false,
      registration: undefined as Effect.Success<ReturnType<typeof defaults>> | undefined,
    }
    const follow = Effect.gen(function* () {
      const local = InterlinkConfig.read(yield* config.entries())
      if (local.on === state.on && local.userTasks === state.userTasks) return
      state.userTasks = local.userTasks
      if (local.on !== state.on) {
        const on = local.on
        state.on = on
        if (on) state.registration = yield* defaults()
        const off = on ? undefined : state.registration
        if (off !== undefined) state.registration = undefined
        if (off !== undefined) yield* off.dispose
      }
      yield* ctx.tool.reload()
    })
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, follow)
    const first = InterlinkConfig.read(loaded.entries)
    state.on = first.on
    state.userTasks = first.userTasks
    if (state.on) state.registration = yield* defaults()

    /**
     * CP-ocp-104 2.2: the user marker. One stored admission notice before an input the server stamped (2.1), where
     * this Location has Interlink and its marker on; read at admission, so it follows the same reloads. Input with no
     * origin (a plugin's, an imported row's) and Interlink's own and system input get none.
     */
    yield* ctx.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        const origin = AcfOrigin.read(event.metadata)
        if (origin === undefined) return
        const entries = yield* config.entries()
        const local = InterlinkConfig.read(entries)
        if (!local.on || !local.marker) return
        const text = InterlinkMarker.label(origin, InterlinkMarker.userName(Config.latest(entries, "username")))
        if (text === undefined) return
        event.notices.push({
          text,
          stored_notice: {
            producer: InterlinkMarker.PRODUCER,
            key: InterlinkMarker.key(event.messageID),
            kind: "event",
          },
        })
      }),
    )

    /**
     * 2.13: the limits for a send from this Location: the sending agent's own `interlink_per_turn`, else this
     * Location's `per_turn`, and its `pair_limit`; the service's defaults apply to what neither sets.
     */
    const limitsOf = (context: Tool.Context) =>
      Effect.gen(function* () {
        const local = InterlinkConfig.read(yield* config.entries())
        const agent = yield* agents.get(Agent.ID.make(context.agent))
        const perTurn = agent?.interlinkPerTurn ?? local.perTurn
        return {
          ...(perTurn === undefined ? {} : { perTurn }),
          ...(local.pairLimit === undefined ? {} : { pairLimit: local.pairLimit }),
        }
      })

    const source = (context: Tool.Context): Permission.Source => ({
      type: "tool",
      messageID: context.messageID,
      id: context.id,
    })

    /** Allow-or-Ask without asking: fails only on a configured deny (§2.11 non-asking evaluations). */
    const contactable = (context: Tool.Context, resources: readonly string[], action = InterlinkText.action) =>
      permission
        .assertNotDenied({
          sessionID: context.sessionID,
          agent: context.agent,
          action,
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
      const read = yield* service.identify(recipient).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      if (read.missing)
        return yield* fail(
          recipient.agent === undefined
            ? InterlinkText.refusal.noDefaultAgent(recipientID)
            : InterlinkText.refusal.unknownAgent(recipientID, recipient.agent),
        )
      // §2.7: a send to a holder that can no longer see the tool closes the tasks it holds.
      const reachable = yield* service.reachable(recipient).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      if (!reachable) yield* service.replyTool(recipient.id, false)
      // 2.1: a session whose Location has Interlink off is not a recipient, read before any ask. A send already past
      // this read when the switch changes may finish (maintainer, 2026-11-09).
      if (!read.on) return yield* fail(InterlinkText.refusal.off(recipientID))
      if (kind === "task" && !reachable) return yield* fail(InterlinkText.refusal.noReturnTool(recipientID))
      const profile = read.identity.profile
      // P-2: an unknown profile fails closed, except a selected model none of the agent's listed profiles names, which
      // is named by its model ID (`InterlinkIdentity.contact`).
      const model = InterlinkIdentity.unlistedModel(read.identity)
      if (profile.state === "unknown" && model === undefined)
        return yield* fail(
          InterlinkText.refusal.profileUnknown(recipientID, profile.reason, read.identity.selectedModel?.id),
        )
      // The agent the recipient runs as: P-2 resolves an unset stored agent to its project's default (`Agent.select`).
      const agentID = read.identity.agentID ?? recipient.agent
      if (agentID === undefined) return yield* fail(InterlinkText.refusal.noDefaultAgent(recipientID))
      const resources = InterlinkIdentity.contact(agentID, read.identity)
      // Not reached after the check above; kept so a send never asserts an empty set.
      if (resources === undefined) return yield* fail(InterlinkText.refusal.profileUnknown(recipientID, "unlisted"))
      // What a plain denial of the whole contact may name (`authorize`): the model, with the two resources whose rules
      // decide whether the model is what was refused.
      const cause =
        model === undefined
          ? undefined
          : {
              model,
              bare: InterlinkIdentity.resource(agentID),
              qualifier: InterlinkIdentity.modelResource(agentID, model),
            }
      return { recipient, identity: read.identity, resources, cause }
    })

    /**
     * The send's assertion over all its resources, which may ask (§2.11). Returns whether it could have asked: an
     * evaluated allow is what `assert` would find too, so it is not asserted again and nothing is rechecked.
     */
    const authorizeOver = Effect.fnUntraced(function* (
      context: Tool.Context,
      resources: readonly string[],
      metadata: { readonly kind: "task" | "message"; readonly target: string },
      action = InterlinkText.action,
    ) {
      // `save` is the resources, as for native asks with reusable patterns: "Always allow" saves them for the sender's
      // project and "Allow until restart" for its conversation (2.11). The reset ask carries none (2.13).
      const input = {
        sessionID: context.sessionID,
        agent: context.agent,
        action,
        resources: [...resources],
        save: [...resources],
        source: source(context),
        metadata: { ...metadata },
      }
      if (yield* permission.allows(input).pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed(false))))
        return false
      yield* ctx.permission.assert(input)
      return true
    })
    const authorize = (
      context: Tool.Context,
      checked: Effect.Success<ReturnType<typeof target>>,
      kind: "task" | "message",
    ) =>
      authorizeOver(context, checked.resources, { kind, target: InterlinkIdentity.label(checked.identity) }).pipe(
        // The native denial of the whole contact (the host's `Tool.Error` carries its `Permission.BlockedError`, whose
        // message is what the session error shows). A policy's own reason is kept as it is. A plain one names the
        // model only when the denial's own rule snapshot shows the model-ID qualifier denied and the bare agent not:
        // a pure read of the rules it was decided on, never a further check. It stays the same typed denial.
        Effect.catchTag("Tool.Error", (error) => {
          const cause = checked.cause
          if (
            cause === undefined ||
            !(error.error instanceof Permission.BlockedError) ||
            error.error.reason !== undefined ||
            Permission.evaluate(error.error.permission, cause.qualifier, error.error.rules).effect !== "deny" ||
            Permission.evaluate(error.error.permission, cause.bare, error.error.rules).effect === "deny"
          )
            return Effect.fail(error)
          const reason = InterlinkText.refusal.modelDenied(checked.recipient.id, cause.model.id)
          const denied = new Permission.BlockedError({
            rules: error.error.rules,
            permission: error.error.permission,
            resources: error.error.resources,
            reason,
          })
          return Effect.fail(new ToolSchema.Error({ message: reason, error: denied }))
        }),
      )

    /**
     * §2.13 the pair-limit reset ask: native Allow once or Reject, with no `save`. Its default is ask; a configured
     * allow resets without asking, and a deny is Q3's plain refusal.
     */
    const resetAsk = (context: Tool.Context, resources: readonly string[]) => (info: InterlinkLimits.Ask) =>
      ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        action: InterlinkText.resetAction,
        resources: [...resources],
        source: source(context),
        metadata: {
          interlink_reset: {
            pair: [...info.pair],
            count: info.count,
            limit: info.limit,
            since: info.since,
            sender: info.sender,
            recent: info.recent.map((item) => ({ ...item })),
          },
        },
      })

    /**
     * The reset ask for a task's other party, whom these sends reach by the task, not by an `interlink` rule. Its
     * resource is the agent that party runs as (`agentOf`), resolved only when the ask is raised; one that resolves to
     * no agent is refused, never asked about as "".
     */
    const partyReset =
      (context: Tool.Context, partyID: SessionSchema.ID, party: SessionSchema.Info | undefined) =>
      (info: InterlinkLimits.Ask) =>
        Effect.gen(function* () {
          if (party === undefined) return yield* fail(InterlinkText.refusal.recipientGone(partyID))
          const agent = yield* service.agentOf(party).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
          if (agent === undefined) return yield* fail(InterlinkText.refusal.noDefaultAgent(partyID))
          return yield* resetAsk(context, [InterlinkIdentity.resource(agent)])(info)
        })

    /**
     * 2.1: the sender's own switch, read once when a counted send's callback runs, before any Interlink or reset ask,
     * as Schedule rechecks its flag on each call (`tool/plugin/schedule.ts:57-64`: a request keeps the tools it started
     * with after a reload). So a callback from a tool snapshot taken before the reload is refused here; a send that has
     * passed this read and then waits on an ask or on a project may finish.
     */
    const senderOn = Effect.fnUntraced(function* (caller: SessionSchema.Info) {
      if (!(yield* service.on(caller).pipe(Effect.catchTag("AcfInterlink.Refused", refused))))
        return yield* fail(InterlinkText.refusal.senderOff)
    })

    /**
     * The authorization rule after a permission ask (§2.11; MF-06, LS-M01): a task goes on only if its recipient can
     * still return it, judged on a read taken after the wait. Whether Interlink is still on is not checked again: a
     * send under way when the switch changes may finish, as with OpenCode's own configuration switches (2.1).
     */
    const afterAsk = Effect.fnUntraced(function* (
      fresh: { readonly reachable: boolean; readonly holder?: SessionSchema.ID; readonly label: string },
      kind: "task" | "message",
    ) {
      // §2.7: a holder that can no longer see the tool closes the tasks it holds, as at the first check.
      if (!fresh.reachable && fresh.holder !== undefined) yield* service.replyTool(fresh.holder, false)
      if (kind === "task" && !fresh.reachable) return yield* fail(InterlinkText.refusal.noReturnTool(fresh.label))
    })

    /**
     * After any ask, a fresh read of the session and its loaded Location: the return tool (`afterAsk`) and the
     * selection, which may have moved meanwhile.
     */
    const recheck = Effect.fnUntraced(function* (
      context: Tool.Context,
      checked: Effect.Success<ReturnType<typeof target>>,
      kind: "task" | "message",
    ) {
      const current = yield* service.session(checked.recipient.id)
      if (current === undefined) return yield* fail(InterlinkText.refusal.recipientGone(checked.recipient.id))
      const again = yield* service.identify(current).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      const reachable = yield* service.reachable(current).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      yield* afterAsk({ reachable, holder: current.id, label: current.id }, kind)
      const resources =
        again.identity.agentID === undefined
          ? undefined
          : InterlinkIdentity.contact(again.identity.agentID, again.identity)
      if (resources === undefined || resources.join("\n") !== checked.resources.join("\n"))
        return yield* fail(
          // A target named by its model ID, before or after the ask: its agent, model or profile membership may be
          // what changed.
          InterlinkIdentity.unlistedModel(checked.identity) !== undefined ||
            InterlinkIdentity.unlistedModel(again.identity) !== undefined
            ? InterlinkText.refusal.contactChanged
            : InterlinkText.refusal.changed,
        )
      return again.identity
    })

    const result = (input: {
      title: string
      text: string
      sessions: readonly string[]
      receipt?: AcfInterlink.Receipt
      recipientLabel?: string
    }) => ({
      output: input.text,
      content: input.text,
      metadata: {
        title: input.title,
        acf_interlink: { sessions: [...input.sessions] },
        ...(input.recipientLabel === undefined ? {} : { recipientLabel: input.recipientLabel }),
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

    /**
     * ACF: CP-ocp-113 (K 4.2 item 1; CP 2.20): an outbox item's tool result. Its metadata carries native's fields for
     * the CLI collector: a remote task or start is `kind: "task"`, with `id` and `task` both the item's ID; a message
     * or a return keeps its kind, with `task` the task it cites or closes. `service` is the recipient's ServiceID, and
     * there is no `recipient`, which names a local session. `delivery` is the row's state and ties nothing. A
     * re-executed call that finds its row (L-076) builds the same fields from it.
     */
    const remoteResult = (sent: AcfInterlink.RemoteSent, sessionID: string, extra?: string) => {
      const shown = result({
        title: `Interlink ${sent.kind} ${sent.id}`,
        text: [sent.text, ...(extra === undefined ? [] : [extra])].join("\n"),
        sessions: [sessionID],
      })
      const launch = sent.kind === "task" || sent.kind === "start"
      const task = launch ? sent.id : sent.task
      return {
        ...shown,
        metadata: {
          ...shown.metadata,
          id: sent.id,
          kind: launch ? "task" : sent.kind,
          ...(task === undefined ? {} : { task }),
          service: sent.service,
          delivery: sent.delivery,
        },
      }
    }

    /**
     * ACF: CP-ocp-113 (K 3.3, 7.2): a counted message citing a task across services, through native `counted` with
     * the remote pair key (`<service>/<session>`). A start whose session the other service has not named yet counts
     * per turn only: its pair is bound later, once, by the merge (so its receipt reads as a repeat here). A refusal
     * with no effect fails the send, which refunds its slot (R-M8).
     */
    const remoteCite = Effect.fnUntraced(function* (
      context: Tool.Context,
      sender: AcfInterlink.SenderRef,
      remote: AcfInterlink.RemoteParty,
      prompt: string,
      delivery: Input["delivery"],
      extra?: string,
    ) {
      const sent = yield* service
        .counted(
          {
            sender: context.sessionID,
            ...(remote.recipient === undefined ? {} : { recipient: remote.recipient }),
            first: InterlinkText.firstLine(prompt),
            ...(yield* limitsOf(context)),
          },
          resetAsk(context, remote.resources),
          () => service.remoteCite(sender, remote, { prompt, ...(delivery === undefined ? {} : { delivery }) }),
          (value) => ({
            id: value.id,
            kind: "message",
            recipient: remote.recipient ?? context.sessionID,
            state: "pending",
            repeated: value.repeated || remote.recipient === undefined,
          }),
        )
        .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      return remoteResult(sent, context.sessionID, extra)
    })

    /**
     * ACF: CP-ocp-113 (K 3.1; CP 2.2): new reach to another service. A task or message to a session there is authorized
     * over the descriptor B's lookup named (the cache, else `query lookup`); a start over the agent and alias the caller
     * names, which B checks against what it would assert. Then the counts through native `counted` with the remote
     * pair key (a start counts per turn only), and the outbox write with its first attempt inline. A label-addressed
     * call's result names what the label resolved to.
     */
    const reachRemote = Effect.fnUntraced(function* (
      input: RemoteInput,
      kind: "task" | "message",
      prompt: string,
      context: Tool.Context,
      sender: AcfInterlink.SenderRef,
      target: AcfInterlink.RemoteTarget,
    ) {
      const shown = target.label ?? target.reference
      const addressed =
        target.label === undefined ? undefined : InterlinkText.peer.address.addressed(target.label, target.reference)
      if (kind === "task" && input.target_project !== undefined) {
        if (input.sessionID !== undefined) return yield* fail(InterlinkText.refusal.target)
        if (input.agent === undefined) return yield* fail(InterlinkText.refusal.noAgent)
        const resources = InterlinkIdentity.resources(
          input.agent,
          input.model_profile === undefined ? { state: "none" } : { state: "known", alias: input.model_profile },
        )
        yield* authorizeOver(context, resources, {
          kind: "task",
          target: `${input.agent} in ${input.target_project} on ${shown} (new session)`,
        })
        const sent = yield* service
          .counted(
            { sender: context.sessionID, first: InterlinkText.firstLine(prompt), ...(yield* limitsOf(context)) },
            () => Effect.void,
            () =>
              service.remoteReach(sender, {
                kind: "start",
                target,
                prompt,
                start: {
                  project: input.target_project!,
                  agent: input.agent!,
                  ...(input.model_profile === undefined ? {} : { profile: input.model_profile }),
                  ...(input.model === undefined ? {} : { model: input.model }),
                },
                resources,
              }),
            // Its pair is bound once B names the session, by the merge (K 7.2): a repeat here.
            (value) => ({ id: value.id, kind: "task", recipient: context.sessionID, state: "pending", repeated: true }),
          )
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        return remoteResult(sent, context.sessionID, addressed)
      }
      if (target.session === undefined) return yield* fail(InterlinkText.refusal.target)
      const descriptor = yield* service.remoteLookup(target).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      if (descriptor.agentID === null) return yield* fail(InterlinkText.peer.lookup.noAgent(target.session, shown))
      const resources = InterlinkIdentity.resources(
        descriptor.agentID,
        descriptor.profileAlias === null ? { state: "none" } : { state: "known", alias: descriptor.profileAlias },
      )
      // As native's first check: the bare agent without asking, then the whole set, which may ask.
      if (!(yield* contactable(context, [resources[0]!])))
        return yield* fail(InterlinkText.refusal.denied(`${target.session} on ${shown}`))
      yield* authorizeOver(context, resources, {
        kind,
        target: `${descriptor.agentID}${descriptor.profileAlias === null ? "" : `#${descriptor.profileAlias}`}:${target.session} on ${shown}`,
      })
      const recipient = InterlinkPeerScope.remoteParty(target.service, target.session) as SessionSchema.ID
      const sent = yield* service
        .counted(
          {
            sender: context.sessionID,
            recipient,
            first: InterlinkText.firstLine(prompt),
            ...(yield* limitsOf(context)),
          },
          resetAsk(context, resources),
          () =>
            service.remoteReach(sender, {
              kind,
              target,
              prompt,
              ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
              resources,
            }),
          (value) => ({ id: value.id, kind, recipient, state: "pending", repeated: value.repeated }),
        )
        .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      return remoteResult(sent, context.sessionID, addressed)
    })

    /**
     * A send's result. It says when the send woke an idle recipient (2.5), or when the recipient is running but
     * waiting to retry its provider (ISC 517): one indexed read, only for a running recipient the send did not wake.
     */
    const accepted = Effect.fnUntraced(function* (
      receipt: AcfInterlink.Receipt,
      sender: string,
      label: string,
      extra?: string,
    ) {
      const retry = receipt.started ? undefined : yield* service.retrying(receipt.recipient)
      return result({
        title: `Interlink ${receipt.kind} → ${label}`,
        text: [
          InterlinkText.receipt.accepted(receipt.kind, receipt.id, label),
          ...(receipt.started ? [InterlinkText.receipt.started] : []),
          ...(retry === undefined
            ? []
            : [InterlinkText.receipt.retrying(retry.attempt, retry.at, InterlinkText.providerError(retry.error))]),
          ...(extra === undefined ? [] : [extra]),
        ].join("\n"),
        sessions: [sender, receipt.recipient],
        receipt,
        recipientLabel: label,
      })
    })

    /**
     * CP-ocp-121 C8a: a User Task's result. No `kind`, `recipient` or `acf_interlink`, so B5's sent-row branch and its
     * view refresh hint (`util/interlink-sent.ts`, `client/src/solid/interlink.ts`) do not take it for a session send.
     */
    const userResult = (id: string, action: "sent" | "closed", text: string) => ({
      output: text,
      content: text,
      metadata: { title: "User Task", user_task: { id, action } },
    })

    /**
     * CP-ocp-121 C6 step 5: a task to the user. It needs the field rules, the sender's switch, the `interlink` permission
     * over `@user` (native semantics: an allow passes, a configured ask asks, a deny refuses without asking) and the
     * shared per-turn cap. No pair limit and no reset ask: a User Task has no reply loop.
     */
    const sendUserTask = Effect.fnUntraced(function* (
      input: RemoteUserInput,
      context: Tool.Context,
      caller: SessionSchema.Info,
      sender: AcfInterlink.SenderRef,
    ) {
      if (input.kind !== "task") return yield* fail(InterlinkText.refusal.userKind)
      // ACF: CP-ocp-113: `service` addresses a session on another service, so a User Task refuses it like the rest.
      const fields = [...sessionOnly, "service" as const].filter((field) => input[field] !== undefined)
      if (fields.length > 0) return yield* fail(InterlinkText.refusal.userFields(fields))
      // `prompt` is the explanation the user opens the task to read; a title in `description` cannot stand in for it,
      // so a prompt of only whitespace is refused like an empty one, whatever `description` says.
      if (input.prompt === undefined || input.prompt.trim().length === 0)
        return yield* fail(InterlinkText.refusal.prompt)
      // CP-ocp-123 4.1 (2.3): only `async: false` waits, and `questions` are answered on the form a waiting call shows;
      // a task that doesn't wait is answered in the user's own words. An empty `questions` counts as none.
      if ((input.questions?.length ?? 0) > 0 && input.async !== false)
        return yield* fail(InterlinkText.refusal.asyncQuestions)
      yield* senderOn(caller)
      if (!(yield* contactable(context, [USER]))) return yield* fail(InterlinkText.refusal.userDenied)
      yield* authorizeOver(context, [USER], { kind: "task", target: "the user" })
      const perTurn = (yield* limitsOf(context)).perTurn ?? service.settings.perTurn
      const send = {
        ref: sender,
        identity: sender.identity,
        // §14.3: a long subject is cut, not refused; a refusal costs a retry, and the retry becomes the pointer.
        subject: AcfUserTasks.subject(input),
        perTurn,
      }
      // CP-ocp-123 4.2: `async: false` declares the wait; every other send returns at once, as before.
      const sent =
        input.async === false
          ? yield* InterlinkUserTaskWait.wait({
              userTasks: service.userTasks,
              forms,
              send,
              prompt: input.prompt,
              questions: input.questions ?? [],
              tool: { messageID: context.messageID, id: context.id },
            })
          : yield* service.userTasks.send(send)
      if (sent.type === "per-turn") return yield* fail(InterlinkText.refusal.perTurn(sent.limit))
      if (sent.type === "gone") return yield* fail(InterlinkText.refusal.userGone)
      // The receipt keeps v0.8's `action: "sent"`, which inter-coordination's collector reads; `outcome` is new (M9).
      if (sent.type === "answered") {
        const text = InterlinkText.receipt.userTaskAnswered(sent.id, input.questions ?? [], sent.answer)
        return {
          output: text,
          content: text,
          metadata: {
            title: "User Task",
            user_task: { id: sent.id, action: "sent", outcome: "answered" },
            answer: sent.answer,
          },
        }
      }
      // An ordinary result, so the turn goes on (`Form.ask` gives a cancel as a value: `tool/AGENTS.md`); the cancel's
      // own message is not passed on, and the task stays open for a later answer.
      if (sent.type === "waited") {
        const text = InterlinkText.receipt.userTaskWaitEnded(sent.id)
        return {
          output: text,
          content: text,
          metadata: { title: "User Task", user_task: { id: sent.id, action: "sent", outcome: "waited" } },
        }
      }
      return userResult(sent.id, "sent", InterlinkText.receipt.userTask(sent.id))
    })

    /** §2.4: a task that starts a new top-level session. The sender check (§2.3 step 1.1) has already run. */
    const startSession = Effect.fnUntraced(function* (
      input: Input & { target_project: string; prompt: string },
      context: Tool.Context,
      sender: AcfInterlink.SenderRef,
    ) {
      if (input.agent === undefined) return yield* fail(InterlinkText.refusal.noAgent)
      // 1. Project: by ID, name or one of its directories; never created.
      const wanted = input.target_project
      const fold = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value)
      const directories = (project: { canonical: string; sandboxes: readonly string[] }) => [
        project.canonical,
        ...project.sandboxes,
      ]
      const matches = (yield* service.projects()).flatMap((project) => {
        if (project.id === wanted || project.name === wanted) return [{ project, directory: project.canonical }]
        const directory = directories(project).find((item) => fold(path.resolve(item)) === fold(path.resolve(wanted)))
        return directory === undefined ? [] : [{ project, directory }]
      })
      if (matches.length === 0) return yield* fail(InterlinkText.refusal.noProject(wanted))
      if (matches.length > 1)
        return yield* fail(
          InterlinkText.refusal.manyProjects(
            wanted,
            matches.map((match) => match.project.name ?? match.project.id),
          ),
        )
      const match = matches[0]
      // Preflight without persisting: refuse before anything is written if ownership moved.
      if ((yield* service.preflight(match.directory)) !== match.project.id)
        return yield* fail(InterlinkText.refusal.ownership(match.directory))
      // 2. Directory gate in the caller's session, by native containment.
      const directory = yield* files
        .resolve({ path: match.directory, kind: "directory" })
        .pipe(Effect.catchCause(() => fail(InterlinkText.refusal.ownership(match.directory))))
      yield* files.authorizeExternal([directory], context).pipe(
        Effect.catchTag("Permission.BlockedError", (error) => fail(error.message)),
        Effect.catchTag("Permission.CorrectedError", (error) => fail(error.feedback)),
        Effect.catchTag("Session.NotFoundError", () => fail(InterlinkText.refusal.unknown(context.sessionID))),
        Effect.catchIf(
          (error): error is Error => error instanceof Error,
          (error) => fail(error.message),
        ),
      )
      // 3. Agent and model, read in the target project's own Location.
      const where = Location.Ref.make({ directory: AbsolutePath.make(path.resolve(match.directory)) })
      const agentID = Agent.ID.make(input.agent)
      const read = yield* service
        .catalog(where, agentID, input.model_profile, input.model)
        .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      // 2.1: no session is started in a project where Interlink is off, read before any ask (as for a recipient).
      if (!read.on) return yield* fail(InterlinkText.refusal.projectOff(match.project.name ?? match.project.id))
      if (read.agent === undefined) return yield* fail(InterlinkText.refusal.agentMissing(input.agent))
      if (read.agent.hidden) return yield* fail(InterlinkText.refusal.hiddenAgent(input.agent))
      // CP-102 P-3: an unverified target generation cannot show whether the agent is profiled; refuse as unknown.
      if (read.read?.state !== "ready")
        return yield* fail(InterlinkText.refusal.profileUnknown(`agent ${input.agent}`, "catalog-unavailable"))
      const profiles = read.read.profiles
      const aliases = profiles.map((profile) => profile.alias)
      if (profiles.length > 0 && input.model !== undefined)
        return yield* fail(InterlinkText.refusal.rawModel(input.agent, aliases))
      if (profiles.length === 0 && input.model_profile !== undefined)
        return yield* fail(InterlinkText.refusal.unprofiled(input.agent))
      const choose = (list: typeof profiles, selected: Model.Ref | undefined) =>
        list.length === 0
          ? undefined
          : input.model_profile === undefined
            ? (list.find(
                (profile) => profile.model.providerID === selected?.providerID && profile.model.id === selected.id,
              ) ?? list[0])
            : list.find((profile) => profile.alias === input.model_profile)
      const profileOf = (picked: ReturnType<typeof choose>): AcfAgentIdentity.Profile =>
        picked === undefined ? { state: "none" } : { state: "known", alias: picked.alias }
      const chosen = choose(profiles, read.read.default)
      if (profiles.length > 0 && chosen === undefined)
        return yield* fail(InterlinkText.refusal.noProfile(input.agent, input.model_profile ?? "", aliases))
      const agent = read.agent.id
      const resources = InterlinkIdentity.resources(agent, profileOf(chosen))
      const label = `agent ${read.agent.id}`
      const projectName = match.project.name ?? match.project.id
      // A task needs a recipient that can return it; refused before the caller is asked anything.
      if (!read.reachable) return yield* fail(InterlinkText.refusal.noReturnTool(label))
      // The caller's `interlink` rule, which may ask. After an ask the target project is read again and the one rule
      // applies (LS-M01): nothing is created on the strength of the read taken before the wait.
      const asked = yield* authorizeOver(context, resources, {
        kind: "task",
        target: `${read.agent.id} in ${projectName} (new session)`,
      })
      const now = asked
        ? yield* service
            .catalog(where, agentID, input.model_profile, input.model)
            .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        : read
      if (asked) {
        if (now.agent === undefined || now.agent.hidden)
          return yield* fail(InterlinkText.refusal.agentMissing(input.agent))
        yield* afterAsk({ reachable: now.reachable, label }, "task")
        // LC-M02: the agent and profile are chosen again from the fresh read. A resource set other than the one the ask
        // authorized is refused without a second ask, as an existing session's recheck refuses one; a new model behind
        // the same alias goes on, on the fresh selection.
        const fresh = now.read?.state === "ready" ? now.read.profiles : undefined
        const again =
          fresh === undefined ? undefined : choose(fresh, now.read?.state === "ready" ? now.read.default : undefined)
        if (
          fresh === undefined ||
          now.agent?.id !== agent ||
          (fresh.length > 0 && again === undefined) ||
          InterlinkIdentity.resources(agent, profileOf(again)).join("\n") !== resources.join("\n")
        )
          return yield* fail(InterlinkText.refusal.changed)
      }
      // A profiled agent starts on the preflighted profile model (P-3 active); an unprofiled one on the raw model
      // given, checked against what its project serves, or on its native default when none is given.
      if (chosen !== undefined && now.selection === undefined)
        return yield* fail(now.problem ?? InterlinkText.refusal.unavailableModel(chosen.alias))
      const model =
        now.selection ??
        (input.model === undefined
          ? undefined
          : yield* Effect.try({ try: () => Model.Ref.parse(input.model!), catch: () => undefined }).pipe(
              Effect.catch(() => fail(InterlinkText.refusal.unavailableModel(input.model!))),
            ))
      if (model !== undefined && !now.available.has(`${model.providerID}/${model.id}`))
        return yield* fail(InterlinkText.refusal.unavailableModel(`${model.providerID}/${model.id}`))
      // 4–5. Create the root session and admit the first task.
      // A new pair: only the per-turn limit applies; the task counts as the pair's first exchange (§2.13).
      const receipt = yield* service
        .counted(
          { sender: context.sessionID, first: InterlinkText.firstLine(input.prompt), ...(yield* limitsOf(context)) },
          () => Effect.void,
          () =>
            service.start({
              sender,
              location: where,
              agent,
              ...(model === undefined ? {} : { model }),
              prompt: input.prompt,
              description: input.description,
            }),
          (value) => value,
        )
        .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      return yield* accepted(receipt, context.sessionID, `${read.agent.id} (new session ${receipt.recipient})`)
    })

    const execute = Effect.fnUntraced(function* (given: RemoteUserInput, context: Tool.Context) {
      let input = given
      const ref = { sessionID: context.sessionID, messageID: context.messageID, callID: context.id }
      // L-076: a re-executed tool call finds the row its first execution wrote, and finishes that admission.
      const earlier = yield* service.byCall(ref)
      if (earlier !== undefined) {
        const receipt = yield* service.resume(earlier).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        return yield* accepted(receipt, context.sessionID, receipt.recipient)
      }
      // ACF: CP-ocp-113 (L-076): the outbox item this call's first execution wrote; nothing is written or sent again.
      const remoteEarlier = yield* service.remoteByCall(ref)
      if (remoteEarlier !== undefined) return remoteResult(remoteEarlier, context.sessionID)
      // CP-ocp-121 C6 step 1: a re-executed User Task call returns its first receipt, before the cap is checked.
      if (input.user === true) {
        const prior = yield* service.userTasks.byCall(ref)
        if (prior !== undefined) return userResult(prior.id, "sent", InterlinkText.receipt.userTask(prior.id))
      }
      const caller = yield* service.session(context.sessionID)
      if (caller === undefined) return yield* fail(InterlinkText.refusal.unknown(context.sessionID))
      // §2.9: a mechanism rule, checked before any permission evaluation, whatever the rules say.
      if (caller.parentID !== undefined) return yield* fail(InterlinkText.refusal.subagentSender)
      // P-1: frozen now, before any ask or wait.
      const identity = yield* service.sender(context).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      const sender = { ...ref, identity }
      // ACF: CP-ocp-113 (CP 2.15, 8.10 C-1): a call carrying `service` or a peer reference goes only while K is
      // `linked`; otherwise it is refused with K's state before anything is counted or written. A User Task send is
      // never remote: it refuses `service` with its own fields' text whatever K's state is, below. A cancel ignores
      // `user` (CP-ocp-121), so a cancel naming it keeps K's address rules.
      const carried =
        service.remoteSchema && !(input.user === true && input.cancel === undefined)
          ? InterlinkPeerGuard.carried(InterlinkText.name, input)
          : undefined
      if (carried?.type === "malformed") return yield* fail(carried.message)
      if (carried?.type === "intent") {
        const state = yield* service.remoteState
        if (state !== undefined) return yield* fail(InterlinkText.peer.unready(state, false))
        if (input.cancel !== undefined) return yield* fail(InterlinkText.peer.address.cancelRemote)
      }

      if (input.cancel !== undefined) {
        // A cancel that also names a session, a task, a delivery or a new session's fields could be read as a send
        // as well, so it is refused, naming those fields. description, kind and user change nothing a cancel does,
        // and models add them unprompted: they are ignored.
        const ambiguous = (["sessionID", "task", "delivery", ...creation] as const).filter(
          (field) => input[field] !== undefined,
        )
        if (ambiguous.length > 0) return yield* fail(InterlinkText.refusal.cancelAlone(ambiguous))
        // CP-ocp-121 C6 step 4: a User Task of this session's is closed here; any other ID goes on to the peer cancel.
        const own = yield* service.userTasks.get(input.cancel)
        if (own !== undefined) {
          if (own.row.sender_session !== context.sessionID)
            return yield* fail(InterlinkText.refusal.notCaller(input.cancel))
          const closed = yield* service.userTasks.close(own.row.id, context.sessionID)
          return userResult(
            own.row.id,
            "closed",
            closed.type === "closed"
              ? InterlinkText.receipt.userClosed(own.row.id)
              : InterlinkText.receipt.alreadyClosed(own.row.id, closed.state),
          )
        }
        // ACF: CP-ocp-113 (K 3.6 at A): a cancel of this session's own outbox task, whatever its switch says.
        const remoteCancel = yield* service
          .remoteCancel(context.sessionID, input.cancel as AcfInterlink.ID, input.prompt)
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        if (remoteCancel !== undefined)
          return result({
            title: `Interlink cancel ${input.cancel}`,
            text: remoteCancel,
            sessions: [context.sessionID],
          })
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

      // CP-ocp-121 C6 step 5: a User Task returns here, before the session send's defaults and gates.
      if (input.user === true) return yield* sendUserTask(input, context, caller, sender)

      const kind = input.kind ?? "message"
      // CP-ocp-123 4.1: a send to a session takes neither User Task field; it is refused before its gates.
      const shaping = userOnly.filter((field) => input[field] !== undefined)
      if (shaping.length > 0) return yield* fail(InterlinkText.refusal.userOnly(shaping))
      if (input.prompt === undefined || input.prompt.length === 0) return yield* fail(InterlinkText.refusal.prompt)
      const prompt = input.prompt
      const named = creation.filter((field) => input[field] !== undefined)
      if (kind !== "task" && named.length > 0) return yield* fail(InterlinkText.refusal.taskOnly(named))
      if (input.sessionID !== undefined && named.length > 0)
        return yield* fail(InterlinkText.refusal.creationFields(named))
      // 2.1: every counted send reads the sender's switch at entry (a closing return is not counted; a converted one
      // reads it where it becomes counted, below).
      if (kind !== "return") yield* senderOn(caller)

      if (carried?.type === "intent") {
        // A return, or a message citing a task, is routed by its task (K 3.1 step 2): never by `service`.
        if (kind === "return" || input.task !== undefined) return yield* fail(InterlinkText.peer.address.taskRouted)
        const address = yield* service
          .remoteAddress({
            ...(input.service === undefined ? {} : { service: input.service }),
            ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
          })
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        if (address.type === "remote") return yield* reachRemote(input, kind, prompt, context, sender, address)
        // This service, however it was named: the local path, with the bare session.
        const { service: _named, ...local } = input
        input = { ...local, ...(address.sessionID === undefined ? {} : { sessionID: address.sessionID }) }
      }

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
            prompt,
            description: input.description,
            delivery: input.delivery,
          })
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        // ACF: CP-ocp-113 (K 3.5): a peer task's return was written to the outbox; its first attempt goes inline.
        const peerTask = task.sender_session === null
        if (closing !== undefined && peerTask) {
          const sent = yield* service.remoteAttempt(closing.id)
          if (sent !== undefined) return remoteResult(sent, context.sessionID, InterlinkText.receipt.closed(task.id))
        }
        if (closing !== undefined)
          return yield* accepted(closing, context.sessionID, closing.recipient, InterlinkText.receipt.closed(task.id))
        // A closing return is not a counted send and goes through whatever either switch says; a converted one is.
        // No closable task: an ordinary counted message citing it, to its caller (§2.3 Return); its row is written only
        // after the counted gates pass (Fresh R3). 2.1: its sender's switch is read here, where it becomes counted, and
        // a caller whose Location has Interlink off is not a recipient; both before any ask.
        yield* senderOn(caller)
        // ACF: CP-ocp-113 (K 3.3): a peer task's caller is on another service: the holder's counted citation.
        if (peerTask) {
          const remote = yield* service
            .remoteParty(context.sessionID, task.id)
            .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
          if (remote === undefined) return yield* fail(InterlinkText.refusal.notHolder(input.task))
          return yield* remoteCite(
            context,
            sender,
            remote,
            prompt,
            input.delivery,
            InterlinkText.receipt.asMessage(task.id),
          )
        }
        const taskCaller = yield* service.session(task.sender_session!)
        if (
          taskCaller !== undefined &&
          !(yield* service.on(taskCaller).pipe(Effect.catchTag("AcfInterlink.Refused", refused)))
        )
          return yield* fail(InterlinkText.refusal.off(taskCaller.id))
        const receipt = yield* service
          .counted(
            {
              sender: context.sessionID,
              recipient: task.sender_session!,
              ...(yield* limitsOf(context)),
              first: InterlinkText.firstLine(input.prompt),
            },
            partyReset(context, task.sender_session!, taskCaller),
            () =>
              service.deliver({
                kind: "message",
                sender,
                recipient: task.sender_session!,
                task: task.id,
                prompt,
                description: input.description,
                delivery: input.delivery,
              }),
            (value) => value,
          )
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        return yield* accepted(receipt, context.sessionID, receipt.recipient, InterlinkText.receipt.asMessage(task.id))
      }

      if (kind === "message" && input.task !== undefined) {
        // ACF: CP-ocp-113 (K 3.3): a task whose other party is on another service, cited by its caller or its holder.
        const remote = yield* service
          .remoteParty(context.sessionID, input.task as AcfInterlink.ID)
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        if (remote !== undefined) {
          if (input.sessionID !== undefined && remote.recipient?.split("/")[1] !== input.sessionID)
            return yield* fail(InterlinkText.refusal.notParty(input.task))
          return yield* remoteCite(context, sender, remote, prompt, input.delivery)
        }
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
        // 2.1: a party whose Location has Interlink off is not a recipient, read before any ask.
        if (!(yield* service.on(party).pipe(Effect.catchTag("AcfInterlink.Refused", refused))))
          return yield* fail(InterlinkText.refusal.off(other))
        // Authorized by the task, but still a counted message (§2.13).
        const receipt = yield* service
          .counted(
            {
              sender: context.sessionID,
              recipient: other,
              first: InterlinkText.firstLine(input.prompt),
              ...(yield* limitsOf(context)),
            },
            partyReset(context, other, party),
            () =>
              service.deliver({
                kind: "message",
                sender,
                recipient: other,
                task: task.id,
                prompt,
                description: input.description,
                delivery: input.delivery,
                followup: isCaller && task.state === "open",
              }),
            (value) => value,
          )
          .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        return yield* accepted(receipt, context.sessionID, receipt.recipient)
      }

      if (kind === "task" && input.target_project !== undefined) {
        if (input.sessionID !== undefined) return yield* fail(InterlinkText.refusal.target)
        return yield* startSession(input as Input & { target_project: string; prompt: string }, context, sender)
      }
      if (input.sessionID === undefined) return yield* fail(InterlinkText.refusal.target)

      const checked = yield* target(context, input.sessionID, kind)
      const authorizeAsked = yield* authorize(context, checked, kind)
      // §2.13 counted gates, then the recheck only if the rule or the reset ask asked (§2.11), then admission.
      const sent = yield* service
        .counted(
          {
            sender: context.sessionID,
            recipient: checked.recipient.id,
            first: InterlinkText.firstLine(input.prompt!),
            ...(yield* limitsOf(context)),
          },
          resetAsk(context, checked.resources),
          (resetAsked) =>
            Effect.gen(function* () {
              const identityNow =
                authorizeAsked || resetAsked ? yield* recheck(context, checked, kind) : checked.identity
              const receipt = yield* service.deliver({
                kind,
                sender,
                recipient: checked.recipient.id,
                prompt: input.prompt!,
                description: input.description,
                delivery: input.delivery,
              })
              return { receipt, identityNow }
            }),
          (value) => value.receipt,
        )
        .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      return yield* accepted(sent.receipt, context.sessionID, InterlinkIdentity.label(sent.identityNow))
    })

    /**
     * CP-ocp-111 §2.2: a subagent that may delegate sends a message to its own parent. The same Interlink system as the
     * peer tool (rows, admission, label, limits, wake rule); only the entry differs, because native presence is decided
     * per tool. Always a steer (§2.3 Selection). Every read that can refuse runs before any ask; after an ask the
     * parent's agent and the send bound are read again.
     */
    const parentExecute = Effect.fnUntraced(function* (input: ParentInput, context: Tool.Context) {
      const ref = { sessionID: context.sessionID, messageID: context.messageID, callID: context.id }
      // L-076: a re-executed tool call finds the row its first execution wrote, and finishes that admission.
      const earlier = yield* service.byCall(ref)
      if (earlier !== undefined) {
        const receipt = yield* service.resume(earlier).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
        return yield* accepted(receipt, context.sessionID, receipt.recipient)
      }
      const caller = yield* service.session(context.sessionID)
      if (caller === undefined) return yield* fail(InterlinkText.refusal.unknown(context.sessionID))
      // A backstop for a stale tool list: the request hook keeps the tool out of top-level sessions.
      const parentID = caller.parentID
      if (parentID === undefined) return yield* fail(InterlinkText.parent.refusal.noParent)
      const definition = yield* agents.resolve(context.agent, { unfiltered: true })
      if (definition === undefined) return yield* fail(InterlinkText.parent.refusal.notDelegating)
      // P-1: frozen now, before any ask or wait. It also names the model this call was issued on.
      const identity = yield* service.sender(context).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      // Delegation at entry, as the switches are read (GPT M03): a request's tool snapshot keeps its executors, so a
      // callback from one taken before delegation was denied reaches here. Judged as the snapshot judges presence:
      // CP-ocp-102's central rules for the model the call was issued on (its model rules, if any, between the
      // agent's and the session's); natively, the agent's and the session's rules.
      const rules =
        definition.roleProfiles === true && identity.served.state === "known"
          ? ProfileAgent.permissions(definition, identity.served.model, caller.permissions)
          : Permission.merge(definition.permissions, caller.permissions ?? [])
      if (whollyDenied(delegation, rules)) return yield* fail(InterlinkText.parent.refusal.notDelegating)
      if (input.prompt.length === 0) return yield* fail(InterlinkText.refusal.prompt)
      const sender = { ...ref, identity }
      yield* senderOn(caller)
      const parent = yield* service.session(parentID)
      if (parent === undefined) return yield* fail(InterlinkText.refusal.recipientGone(parentID))
      if (!(yield* service.on(parent).pipe(Effect.catchTag("AcfInterlink.Refused", refused))))
        return yield* fail(InterlinkText.refusal.off(parentID))
      // The agent the parent runs as: its stored agent, or its project's default when none is stored (`agentOf`, as the
      // runner selects it). The resource is never "": one that resolves to no agent is refused.
      const runsAs = (session: SessionSchema.Info) =>
        service.agentOf(session).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      const parentAgent = yield* runsAs(parent)
      if (parentAgent === undefined) return yield* fail(InterlinkText.refusal.noDefaultAgent(parentID))
      const resources = [InterlinkIdentity.resource(parentAgent)]
      if (!(yield* contactable(context, resources, InterlinkText.parentAction)))
        return yield* fail(InterlinkText.parent.refusal.parentDenied)
      // §2.3: a parent that is itself a subagent takes the message only while its run still waits on this sender.
      const open = (session: SessionSchema.Info) =>
        session.parentID === undefined ? Effect.succeed(true) : service.parentOpen(session.id, caller.id)
      if (!(yield* open(parent))) return yield* fail(InterlinkText.parent.refusal.parentClosed)
      // The parent's label from facts already read: the agent it runs as, and the sender's frozen project name when
      // both are in the same project, as `interlink` rows show it (no further read).
      const label = InterlinkIdentity.label({
        ...InterlinkIdentity.stored(parent),
        agentID: parentAgent,
        ...(identity.projectID === parent.projectID && identity.projectLabel !== undefined
          ? { projectLabel: identity.projectLabel }
          : {}),
      })
      const asked = yield* authorizeOver(
        context,
        resources,
        { kind: "message", target: label },
        InterlinkText.parentAction,
      )
      const receipt = yield* service
        .counted(
          {
            sender: context.sessionID,
            recipient: parentID,
            first: InterlinkText.firstLine(input.prompt),
            ...(yield* limitsOf(context)),
          },
          resetAsk(context, resources),
          (resetAsked) =>
            Effect.gen(function* () {
              if (asked || resetAsked) {
                // After an ask (GPT M04): a changed agent is refused without a second ask, as on the peer path. It is
                // the agent the parent now runs as, so a new default for a parent with no stored agent is a change too;
                // a new model or profile of the same agent is not.
                const current = yield* service.session(parentID)
                if (current === undefined) return yield* fail(InterlinkText.refusal.recipientGone(parentID))
                const now = yield* runsAs(current)
                if (now === undefined) return yield* fail(InterlinkText.refusal.noDefaultAgent(parentID))
                if (InterlinkIdentity.resource(now) !== resources[0]) return yield* fail(InterlinkText.refusal.changed)
                if (!(yield* open(current))) return yield* fail(InterlinkText.parent.refusal.parentClosed)
              }
              return yield* service.deliver({
                kind: "message",
                sender,
                recipient: parentID,
                prompt: input.prompt,
                description: input.description,
                delivery: "steer",
                child: true,
              })
            }),
          (value) => value,
        )
        .pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      // §2.4: the parent's synchronous call, as it stands now.
      const waiting = yield* service.waiting(parentID, caller)
      const extra =
        waiting === "you"
          ? InterlinkText.parent.receipt.waitingForYou
          : waiting === "other"
            ? InterlinkText.parent.receipt.waitingOnOther
            : undefined
      // `accepted` also carries the sent row's display label (CP-ocp-104 B5's `recipientLabel`).
      return yield* accepted(receipt, context.sessionID, label, extra)
    })

    const status = Effect.fnUntraced(function* (input: RemoteStatusInput, context: Tool.Context) {
      const caller: InterlinkStatus.Caller = {
        sessionID: context.sessionID,
        // The bare agent for a cold target; once its profile is read, the set a send would assert, `#alias` or
        // `#<model ID>` included (§2.7, A1-01). A session whose agent is not known is not visible: there is nothing to
        // judge it on.
        visible: (agent, identity) =>
          agent === undefined
            ? Effect.succeed(false)
            : contactable(
                context,
                (identity === undefined ? undefined : InterlinkIdentity.contact(agent, identity)) ?? [
                  InterlinkIdentity.resource(agent),
                ],
              ),
      }
      const done = (text: string) => ({ output: text, content: text, metadata: { title: "session_status" } })
      // ACF: CP-ocp-113 (CP 2.11, 8.10 C-1): `service`, `return` and peer references read another service only
      // while K is `linked`; qualification is explicit, never a local-twin lookup.
      if (service.remoteSchema) {
        const carried = InterlinkPeerGuard.carried(InterlinkText.statusName, input)
        if (carried.type === "malformed") return yield* fail(carried.message)
        if (input.return !== undefined && input.mode !== "task")
          return yield* fail(InterlinkText.peer.address.returnOutsideTask)
        if (carried.type === "intent") {
          const state = yield* service.remoteState
          if (state !== undefined) return yield* fail(InterlinkText.peer.unready(state, true))
          return done((yield* remoteStatus(input, caller)).join("\n").trimEnd())
        }
      }
      return done(yield* InterlinkStatus.render(service, input, caller))
    })

    /** ACF: CP-ocp-113 (CP 2.11): a status call carrying remote intent, routed by what it names, while `linked`. */
    const remoteStatus = Effect.fnUntraced(function* (input: RemoteStatusInput, caller: InterlinkStatus.Caller) {
      const address = (value: { readonly service?: string; readonly sessionID?: string }) =>
        service.remoteAddress(value).pipe(Effect.catchTag("AcfInterlink.Refused", refused))
      const native = (rest: StatusInput) => InterlinkStatus.render(service, rest, caller)
      if (input.mode === "session") {
        const ids = input.sessionIDs ?? []
        if (ids.length === 0) return ['"session" needs sessionIDs.']
        const blocks: string[] = []
        for (const id of ids) {
          const found = yield* address({
            ...(input.service === undefined ? {} : { service: input.service }),
            sessionID: id,
          })
          blocks.push(
            ...(found.type === "remote"
              ? yield* service.remoteSession(found)
              : [yield* native({ mode: "session", sessionIDs: [found.sessionID ?? id] })]),
            "",
          )
        }
        return blocks
      }
      if (input.mode === "active") {
        const found = yield* address({ service: input.service! })
        if (found.type === "remote") return yield* service.remoteActive(found)
        const { service: _named, return: _return, ...rest } = input
        return [yield* native({ ...rest, mode: "active" })]
      }
      if (input.mode === "task") {
        if (input.task === undefined) return ['"task" needs a task ID.']
        if (input.service !== undefined || input.task.startsWith("interlink://"))
          return yield* fail(InterlinkText.peer.address.taskByID)
        const remote = yield* service.remoteTask(caller.sessionID, input.task, input.return === true)
        if (remote === undefined) return [InterlinkText.peer.address.noRemoteTask(input.task)]
        return [...remote.lines]
      }
      return yield* fail(InterlinkText.peer.address.serviceMode)
    })

    yield* ctx.tool.transform((editor) => {
      if (!state.on) return
      // CP-ocp-123 4.8: where User Tasks are on, a User Task with `async: false` is how an agent asks the user and
      // waits, so upstream's `question` leaves this Location's catalog, for every agent and session. Its plugin is
      // registered before this one (`plugin/internal.ts`), and each reload re-runs its `add` before this `remove`.
      // ACF: CP-ocp-113: whatever K's remote schema is.
      if (state.userTasks) editor.remove(QuestionTool.name)
      // ACF: CP-ocp-113 (C-1): the remote fields and paragraph for the whole boot where the enrolment fact is present.
      const description = service.remoteSchema ? InterlinkText.withCatalog([], true) : InterlinkText.description
      // CP-ocp-121 C26: `UserInput` only where User Tasks are on; elsewhere the input is the peer-only one (the
      // description, shared by both, scopes a session task: CP-ocp-123 4.13).
      if (state.userTasks)
        editor.add({
          name: InterlinkText.name,
          options: { permission: InterlinkText.action, codemode: false },
          description,
          input: service.remoteSchema ? RemoteUserInput : UserInput,
          output: Schema.String,
          execute: (input: RemoteUserInput, context: Tool.Context) => execute(input, context),
        })
      else
        editor.add({
          name: InterlinkText.name,
          options: { permission: InterlinkText.action, codemode: false },
          description,
          input: service.remoteSchema ? RemoteInput : Input,
          output: Schema.String,
          execute: (input: RemoteInput, context: Tool.Context) => execute(input, context),
        })
      editor.add({
        name: InterlinkText.statusName,
        options: { permission: InterlinkText.action, codemode: false },
        // ACF: CP-ocp-113 (C-1): `service`, `return` and `peers` for the whole boot where the enrolment fact is present.
        description: service.remoteSchema
          ? [InterlinkText.status.description, InterlinkText.status.remote.peers].join("\n")
          : InterlinkText.status.description,
        input: service.remoteSchema ? RemoteStatusInput : StatusInput,
        output: Schema.String,
        execute: status,
      })
      // CP-ocp-111 §2.1: keyed on the subagent tool's permission, so native presence puts it exactly where delegation
      // is; the request hook keeps it only in subagent sessions.
      editor.add({
        name: InterlinkText.parentName,
        options: { permission: delegation, codemode: false },
        description: InterlinkText.parent.description,
        input: ParentInput,
        output: Schema.String,
        execute: parentExecute,
      })
    })

    // §2.2 catalog: non-hidden agents of any mode the caller is not denied, with their profile aliases. The caller's
    // rules are its agent's for this request's model (CP-ocp-102 C-3: with role profiles on, that model's rules follow
    // the agent's; otherwise the native rules).
    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        // CP-ocp-123 4.5: an answer to a User Task reads, in every request, with a tag naming the task ahead of the
        // user's own content, rendered from the link stored on that row. First, whatever the Location's switches now
        // say, so an answer kept from before a switch-off keeps its tag. An in-place edit of the converted message, so
        // it keeps the source row request preparation maps it to; a replacement object would lose it.
        for (const message of event.messages) {
          if (message.role !== "user") continue
          const answers = AcfOrigin.read(message.metadata)?.answers
          if (answers === undefined) continue
          const tag = InterlinkText.answerTag(answers.task, answers.subject)
          const first = message.content[0]
          if (first?.type === "text" && first.text === tag) continue
          ;(message as { content: typeof message.content }).content = [LLMMessage.text(tag), ...message.content]
        }
        // Off, the hook does nothing else at all, whatever tools the request carries (LC-M01; T-17's byte equality).
        if (!state.on) return
        // CP-ocp-111 §2.1: kept only in a subagent session whose merged rules leave `interlink_parent` open. One
        // session read through the host, only when the request carries the tool. The rules are this request's model's,
        // as for the catalog below and the call-time permission check.
        if (event.tools[InterlinkText.parentName]) {
          const session = yield* ctx.session
            .get({ sessionID: event.sessionID })
            .pipe(Effect.orElseSucceed(() => undefined))
          const own = yield* agents.resolve(event.agent, { model: event.model, permissionsOnly: true })
          if (
            session?.parentID === undefined ||
            own === undefined ||
            whollyDenied(InterlinkText.parentAction, Permission.merge(own.permissions, session.permissions ?? []))
          )
            delete event.tools[InterlinkText.parentName]
        }
        const tool = event.tools[InterlinkText.name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent, { model: event.model, permissionsOnly: true })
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
          service.remoteSchema,
        )
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)

    /**
     * 2.7 for a model switch (C-3; ISC 548 condition 6, ISC 551 C1): a holder's switch can take away the tool its next
     * turn is offered, so the tasks it holds close as after an agent switch. Watched in this Location's own scope: the
     * native Bus delivers a session event to this subscription only when this Location owns the session at
     * publication, and only while this Location is loaded, so nothing is loaded or looked up for it and the event needs
     * no location of its own. Before anything is read, it stops unless Interlink is on here and an agent here has a
     * model rule concerning Interlink, both in memory; only then does the reply-tool check read anything.
     */
    yield* (yield* Bus.Service).subscribe(SessionEvent.ModelSelected).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (!state.on) return
          if (!(yield* agents.list()).some((agent) => InterlinkReads.modelRuled(agent))) return
          yield* service.replyTool(event.data.sessionID)
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logError("Interlink model-switch check failed", { sessionID: event.data.sessionID }).pipe(
                  Effect.annotateLogs({ cause: Cause.pretty(cause) }),
                ),
          ),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
}
