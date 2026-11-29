export * as Permission from "./permission.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Cause, Clock, Context, Deferred, Effect, Layer, Schema } from "effect"
import { Permission } from "@opencode/schema/permission"
import { Bus } from "./bus.js"
import { Location } from "./location.js"
import { Agent } from "./agent.js"
import { SessionErrors } from "./session/error.js"
import { SessionSchema } from "./session/schema.js"
import { SessionStore } from "./session/store.js"
import { Wildcard } from "./util/wildcard.js"
import { PermissionSaved } from "./permission/saved.js"
import { PermissionTemporary } from "./permission/temporary.js"
import { PluginHooks } from "./plugin/hooks.js"
import { Database } from "./database/database.js"
import type { Model } from "@opencode/schema/model"
import { ProfileAgent } from "./acf/profiles/agent.js"
import { ProfileIdentity } from "./acf/profiles/identity.js"
import { SessionMessage } from "@opencode/schema/session-message"

const PermissionEffect = Permission.Effect
export { PermissionEffect as Effect }
export { Rule, Ruleset } from "@opencode/schema/permission"
const missingAgentPermissions: Permission.Ruleset = [{ action: "*", resource: "*", effect: "deny" }]

export const ID = Permission.ID
export type ID = typeof ID.Type

export const Source = Permission.Source
export type Source = typeof Source.Type

export const Request = Permission.Request
export type Request = typeof Request.Type

export const Reply = Permission.Reply
export type Reply = typeof Reply.Type

export interface AssertInput extends Omit<Request, "id" | "message"> {
  readonly id?: ID
  readonly agent?: Agent.ID
}

export interface ReplyInput {
  readonly requestID: ID
  readonly reply: Permission.Decision
  readonly message?: string
}

export interface AskResult {
  readonly id: ID
  readonly effect: Permission.Effect
}

export { Event } from "@opencode/schema/permission"

/**
 * Rules that settle a request which would otherwise ask, for work nobody is present to answer, such as a schedule's
 * check. A request they do not allow is denied. Configured denies still win, as they are evaluated first.
 */
export const Unattended = Context.Reference<Permission.Ruleset | undefined>("@opencode/Permission/Unattended", {
  defaultValue: () => undefined,
})

export class DeclinedError extends Schema.TaggedError<DeclinedError>()("Permission.DeclinedError", {}) {}

export class CorrectedError extends Schema.TaggedError<CorrectedError>()("Permission.CorrectedError", {
  feedback: Schema.String,
}) {
  override get message() {
    return this.feedback
  }
}

export class NoReplyError extends Schema.TaggedError<NoReplyError>()("Permission.NoReplyError", {
  message: Schema.String,
}) {}

export class ResponseError extends Schema.TaggedError<ResponseError>()("Permission.ResponseError", {}) {
  override get message() {
    return "The permission response could not be completed. Retry the original operation; permissions will be checked again."
  }
}

export class BlockedError extends Schema.TaggedError<BlockedError>()("Permission.BlockedError", {
  rules: Permission.Ruleset,
  permission: Schema.String,
  resources: Schema.Array(Schema.String),
  reason: Schema.String.pipe(Schema.optional),
}) {
  override get message() {
    return this.reason ?? `Permission denied: ${this.permission}`
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Permission.NotFoundError", {
  requestID: ID,
}) {}

export class InvalidDecisionError extends Schema.TaggedError<InvalidDecisionError>()(
  "Permission.InvalidDecisionError",
  {
    requestID: ID,
    message: Schema.String,
  },
) {}

export type Error = BlockedError | CorrectedError

/** Core-generated shell pattern provenance; request/save strings remain the full unmodified expression. */
export const PATTERNS = "opencode.pathPatterns"
export const PREFIXES = "opencode.pathPrefixes"
const patternResources = Schema.Array(Schema.String)
const patternPrefixes = Schema.Record(Schema.String, Schema.Number)
export function patterns(metadata: Request["metadata"]): ReadonlyArray<string> {
  const input = metadata?.[PATTERNS]
  return Schema.is(patternResources)(input) ? input : []
}

export function prefixes(metadata: Request["metadata"]): Readonly<Record<string, number>> {
  const input = metadata?.[PREFIXES]
  return Schema.is(patternPrefixes)(input) ? input : {}
}

function offset(resource: string, value: number | undefined) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= resource.length ? value : 0
}

/** Undefined is concrete scope; zero is a pattern without a known literal prefix. */
export function pattern(metadata: Request["metadata"], resource: string) {
  return patterns(metadata).includes(resource) ? offset(resource, prefixes(metadata)[resource]) : undefined
}

export function scoped(input: Pick<AssertInput, "action" | "metadata">) {
  const external = input.action === "external_directory"
  const selected = external ? patterns(input.metadata) : []
  const literal = prefixes(input.metadata)
  // An ordinary read, edit, cwd or literal shell approval carries no hint and asks for its folder as `dir/*`.
  // That final star is the folder, not one filename character: a narrow `?` Allow must not approve it.
  const query = (resource: string) =>
    selected.includes(resource)
      ? offset(resource, literal[resource])
      : external && /[\\/]\*$/.test(resource)
        ? resource.length - 1
        : undefined
  return (resource: string, rules: Permission.Ruleset) => evaluateRule(input.action, resource, rules, query(resource))
}

/**
 * What "Allow always" saves for a web URL: its site, so approving one page doesn't allow every URL. Rules match the URL
 * as written, so the site is kept as written, with and without a path. The site ends where URL parsing ends it,
 * including at `\`, which parsers treat as `/`. A URL with credentials or whitespace in its site
 * (`https://opencode.ai@evil.com` goes to evil.com) saves only itself. Rules treat `*` and `?` as wildcards, so a site
 * with either, such as `https://*`, gets no pattern, and neither does an unusual URL with either: no "Allow always".
 * ACF: the patterns must match the URL that earned them, so the site must end the URL or be followed by a path. A site
 * followed directly by a query (`https://opencode.ai?x`) gets no pattern, since none can name it without matching other
 * sites too, and one followed directly by a fragment (only `image_generate` keeps fragments) saves only itself.
 */
export function site(url: string) {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\]|$)/i.exec(url)?.[0]
  if (origin) return [origin, `${origin}/*`]
  return /[*?]/.test(url) ? [] : [url]
}

export function evaluate(action: string, resource: string, ...rulesets: Permission.Ruleset[]): Permission.Rule {
  return evaluateRule(action, resource, rulesets.flat())
}

function evaluateRule(action: string, resource: string, rules: Permission.Ruleset, query?: number): Permission.Rule {
  return (
    rules.findLast(
      (rule) =>
        Wildcard.match(action, rule.action) &&
        Wildcard.match(resource, rule.resource, query !== undefined && rule.effect === "allow", query),
    ) ?? {
      action,
      resource: "*",
      effect: "ask",
    }
  )
}

export function merge(...rulesets: Permission.Ruleset[]): Permission.Ruleset {
  return rulesets.flat()
}

export interface Interface {
  readonly close: Effect.Effect<void>
  readonly ask: (input: AssertInput) => Effect.Effect<AskResult, SessionErrors.NotFoundError>
  readonly assert: (input: AssertInput) => Effect.Effect<void, Error | SessionErrors.NotFoundError>
  /** Fails only when the rules deny the request; never asks the user. */
  readonly assertNotDenied: (input: AssertInput) => Effect.Effect<void, BlockedError | SessionErrors.NotFoundError>
  /** True only when the rules already allow the request; never asks the user. */
  readonly allows: (input: AssertInput) => Effect.Effect<boolean, SessionErrors.NotFoundError>
  readonly reply: (input: ReplyInput) => Effect.Effect<void, NotFoundError | InvalidDecisionError>
  readonly temporary: {
    readonly list: (
      sessionID: SessionSchema.ID,
    ) => Effect.Effect<ReadonlyArray<Permission.Temporary>, SessionErrors.NotFoundError>
    readonly remove: (input: {
      sessionID: SessionSchema.ID
      id: ID
    }) => Effect.Effect<boolean, SessionErrors.NotFoundError>
  }
  readonly get: (id: ID) => Effect.Effect<Request | undefined>
  readonly forSession: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<Request>>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

type WaitError = DeclinedError | CorrectedError | NoReplyError | ResponseError

/** Core-only ownership at the actual assertion wait; this is not a plugin SDK or HTTP waiter API. */
export type Settlement =
  | { readonly type: "reply"; readonly reply: Permission.Decision }
  | { readonly type: "allowed" | "expired" | "withdrawn" | "closed" | "failed" }

export interface Wait {
  readonly request: Request
  readonly rules: Permission.Ruleset
  wait: Effect.Effect<void, WaitError>
  interrupt: Effect.Effect<void>
  readonly expire: (message: () => string) => Effect.Effect<boolean>
  readonly withdraw: Effect.Effect<boolean>
  readonly claimed: () => boolean
  readonly observe: (callback: (settlement: Settlement) => void) => void
}

export interface PrivateHooks {
  readonly wait: Wait
  readonly grant: {
    readonly input: AssertInput
    readonly rules: Permission.Ruleset
    effect: "ask" | "allow"
  }
  readonly declined: {
    readonly sessionID: SessionSchema.ID
    readonly agent: Agent.ID
    readonly reason: "permission" | "question"
    message: string
    continue: boolean
  }
}

interface Pending {
  readonly request: Request
  readonly agent?: Agent.ID
  /** Already validated before Asked. Native sibling settlement reuses it; no header reads while waiting. */
  readonly issuing?: { readonly agent: Agent.ID; readonly model: Model.Ref }
  readonly deferred: Deferred.Deferred<void, WaitError>
  claimed: boolean
  outcome?: Settlement
  observer?: (settlement: Settlement) => void
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const location = yield* Location.Service
    const agents = yield* Agent.Service
    const database = yield* Database.Service
    const sessions = yield* SessionStore.Service
    const saved = yield* PermissionSaved.Service
    const approvals = yield* PermissionTemporary.Service
    const hooks = yield* PluginHooks.Service
    const pending = new Map<ID, Pending>()
    const grants = approvals.at(location)
    let closed = false

    const root = (sessionID: SessionSchema.ID): Effect.Effect<SessionSchema.ID, SessionErrors.NotFoundError> =>
      Effect.gen(function* () {
        const session = yield* sessions.get(sessionID)
        if (!session) return yield* new SessionErrors.NotFoundError({ sessionID })
        return session.parentID ? yield* root(session.parentID) : session.id
      })

    const temporary = {
      list: Effect.fn("Permission.temporary.list")(function* (sessionID: SessionSchema.ID) {
        const family = yield* root(sessionID)
        return grants.list(family)
      }),
      remove: Effect.fn("Permission.temporary.remove")(function* (input: { sessionID: SessionSchema.ID; id: ID }) {
        const family = yield* root(input.sessionID)
        return grants.remove(family, input.id)
      }),
    }

    function claim(item: Pending) {
      if (pending.get(item.request.id) !== item || item.claimed) return false
      item.claimed = true
      return true
    }

    const finish = Effect.fnUntraced(function* (item: Pending, outcome: Settlement, error?: WaitError) {
      if (item.outcome !== undefined) return
      item.outcome = outcome
      if (pending.get(item.request.id) === item) pending.delete(item.request.id)
      // The decision records a petition grant before its waiting fiber can be cancelled.
      item.observer?.(outcome)
      if (error !== undefined) return yield* Deferred.fail(item.deferred, error)
      yield* Deferred.succeed(item.deferred, undefined)
    })

    const close = Effect.gen(function* () {
      closed = true
      // Claim all close-owned entries before publication yields. Previously claimed replies still own their outcome.
      const items = Array.from(pending.values()).filter(claim)
      yield* Effect.forEach(items, (item) =>
        bus.publish(Permission.Event.Replied, {
          sessionID: item.request.sessionID,
          requestID: item.request.id,
          reply: "reject",
        }),
      ).pipe(
        Effect.ensuring(
          Effect.forEach(items, (item) => finish(item, { type: "closed" }, new DeclinedError())).pipe(
            Effect.andThen(() => Effect.sync(() => pending.clear())),
          ),
        ),
      )
    }).pipe(Effect.uninterruptible)
    yield* Effect.addFinalizer(() => close)

    const wait = (item: Pending, rules: Permission.Ruleset): Wait => ({
      request: item.request,
      rules,
      wait: Deferred.await(item.deferred),
      interrupt: Effect.void,
      claimed: () => item.claimed,
      observe: (callback) => {
        item.observer = callback
        if (item.outcome !== undefined) callback(item.outcome)
      },
      expire: (message) =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            if (closed || !claim(item)) return Effect.succeed(false)
            pending.delete(item.request.id)
            const error = new NoReplyError({ message: message() })
            return bus
              .publish(Permission.Event.Replied, {
                sessionID: item.request.sessionID,
                requestID: item.request.id,
                reply: "reject",
              })
              .pipe(Effect.ensuring(finish(item, { type: "expired" }, error)), Effect.as(true))
          }),
        ),
      withdraw: Effect.uninterruptible(
        Effect.suspend(() => {
          if (closed || !claim(item)) return Effect.succeed(false)
          pending.delete(item.request.id)
          return bus
            .publish(Permission.Event.Replied, {
              sessionID: item.request.sessionID,
              requestID: item.request.id,
              reply: "reject",
            })
            .pipe(Effect.ensuring(finish(item, { type: "withdrawn" }, new DeclinedError())), Effect.as(true))
        }),
      ),
    })

    // The caller has already claimed the entry. Cause-level cleanup also catches native publish/save defects.
    const respond = (item: Pending, input: ReplyInput) =>
      Effect.gen(function* () {
        yield* bus.publish(Permission.Event.Replied, {
          sessionID: item.request.sessionID,
          requestID: item.request.id,
          reply: input.reply === "session" ? "once" : input.reply,
        })
        if (input.reply === "always" && item.request.save?.length)
          yield* saved.add({
            projectID: location.project.id,
            action: item.request.action,
            resources: item.request.save,
          })
        yield* finish(
          item,
          { type: "reply", reply: input.reply },
          input.reply === "reject"
            ? input.message
              ? new CorrectedError({ feedback: input.message })
              : new DeclinedError()
            : undefined,
        )
      }).pipe(Effect.onError(() => finish(item, { type: "failed" }, new ResponseError())))

    const allow = (item: Pending, reply: Reply = "always") =>
      bus
        .publish(Permission.Event.Replied, {
          sessionID: item.request.sessionID,
          requestID: item.request.id,
          reply,
        })
        .pipe(
          Effect.andThen(finish(item, { type: "allowed" })),
          Effect.onError(() => finish(item, { type: "failed" }, new ResponseError())),
        )

    const savedRules = Effect.fnUntraced(function* () {
      return (yield* saved.list({ projectID: location.project.id })).map(
        (item): Permission.Rule => ({
          action: item.action,
          resource: item.resource,
          effect: "allow",
        }),
      )
    })

    const configured = Effect.fnUntraced(function* (
      input: AssertInput,
      prior?: { readonly issuing?: Pending["issuing"] },
    ) {
      const session = yield* sessions.get(input.sessionID)
      if (!session) return yield* new SessionErrors.NotFoundError({ sessionID: input.sessionID })
      const result = yield* agents.resolve(input.agent ?? session.agent, { unfiltered: true }).pipe(
        Effect.map((agent) => ({ agent, message: undefined as string | undefined })),
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause)
          return error instanceof ProfileAgent.ConfigurationError
            ? Effect.succeed({ agent: undefined, message: error.message })
            : Effect.failCause(cause)
        }),
      )
      const agent = result.agent
      const base = merge(agent?.permissions ?? missingAgentPermissions, session.permissions ?? [])
      if (result.message) return { rules: missingAgentPermissions, message: result.message }
      if (agent?.roleProfiles !== true || !ProfileAgent.needsModelRules(agent, input.action)) return { rules: base }
      const evidence =
        prior !== undefined
          ? prior.issuing
          : input.source?.type === "tool"
            ? yield* ProfileIdentity.issuing({
                sessionID: input.sessionID,
                messageID: SessionMessage.ID.make(input.source.messageID),
                agent: agent.id,
              }).pipe(
                Effect.provideService(Database.Service, database),
                Effect.catchTag("ProfileIdentity.EvidenceError", () => Effect.undefined),
              )
            : undefined
      if (!evidence || evidence.agent !== agent.id)
        return {
          rules: base,
          message: `Permission ${input.action} needs the validated issuing model; missing or conflicting executing-model context`,
        }
      return { rules: ProfileAgent.permissions(agent, evidence.model, session.permissions), issuing: evidence }
    })

    function relevant(input: AssertInput, rules: Permission.Ruleset) {
      return rules.filter((rule) => Wildcard.match(input.action, rule.action))
    }

    const evaluateInput = Effect.fnUntraced(function* (
      input: AssertInput,
      prior?: { readonly issuing?: Pending["issuing"] },
    ) {
      const selected = yield* configured(input, prior)
      const rules = selected.rules
      if ("message" in selected && selected.message)
        return { effect: "deny" as const, message: selected.message, rules }
      const rule = scoped(input)
      if (input.resources.some((resource) => rule(resource, rules).effect === "deny"))
        return {
          effect: "deny" as const,
          rules,
          ...("issuing" in selected && selected.issuing ? { issuing: selected.issuing } : {}),
        }
      const issuing = "issuing" in selected && selected.issuing ? { issuing: selected.issuing } : {}
      const transient = grants.has()
        ? yield* temporary
            .list(input.sessionID)
            .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.succeed([])))
        : []
      const all = [
        ...rules,
        ...(yield* savedRules()),
        ...transient.map(
          (grant): Permission.Rule => ({
            action: grant.action,
            resource: grant.resource,
            effect: "allow",
          }),
        ),
      ]
      const effects = input.resources.map((resource) => rule(resource, all).effect)
      const effect: Permission.Effect = effects.includes("ask") ? "ask" : "allow"
      const event = yield* hooks.trigger("permission", "evaluate", {
        sessionID: input.sessionID,
        agent: input.agent,
        action: input.action,
        resources: input.resources,
        metadata: input.metadata,
        source: input.source,
        effect,
      })
      const unattended = yield* Unattended
      if (event.effect !== "ask" || unattended === undefined)
        return { effect: event.effect, message: event.message, rules: all, ...issuing }
      const settled = [...all, ...unattended]
      const allowed = input.resources.every((resource) => rule(resource, settled).effect === "allow")
      if (allowed) return { effect: "allow" as const, rules: all, ...issuing }
      return {
        effect: "deny" as const,
        message: `Permission ${input.action} needs approval, and nobody is present to give it`,
        rules: all,
        ...issuing,
      }
    })

    function request(input: AssertInput, message?: string): Request {
      return {
        id: input.id ?? ID.create(),
        sessionID: input.sessionID,
        action: input.action,
        resources: input.resources,
        save: input.save,
        // Tools copy optional inputs straight into metadata; undefined values are not JSON and would
        // fail the HttpApi response encoder when clients list pending requests.
        metadata:
          input.metadata &&
          Object.fromEntries(Object.entries(input.metadata).filter(([, value]) => value !== undefined)),
        source: input.source,
        message,
      }
    }

    const create = (request: Request, agent?: Agent.ID, issuing?: Pending["issuing"]) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const deferred = yield* Deferred.make<void, WaitError>()
          const item: Pending = { request, agent, deferred, claimed: false, ...(issuing ? { issuing } : {}) }
          if (closed) {
            item.claimed = true
            yield* finish(item, { type: "closed" }, new DeclinedError())
            return item
          }
          if (pending.has(request.id))
            return yield* Effect.die(new Error(`Duplicate pending permission ID: ${request.id}`))
          pending.set(request.id, item)
          yield* bus.publish(Permission.Event.Asked, request).pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                if (pending.get(request.id) === item) pending.delete(request.id)
              }),
            ),
          )
          return item
        }),
      )

    const ask = Effect.fn("Permission.ask")(function* (input: AssertInput) {
      if (closed) return { id: input.id ?? ID.create(), effect: "deny" as const }
      const result = yield* evaluateInput(input)
      const value = request(input, result.message)
      if (result.effect === "ask") yield* create(value, input.agent, "issuing" in result ? result.issuing : undefined)
      return { id: value.id, effect: result.effect }
    })

    const assert = Effect.fn("Permission.assert")((input: AssertInput) =>
      Effect.gen(function* () {
        if (closed) return yield* Effect.die(new DeclinedError())
        const result = yield* evaluateInput(input)
        const grant =
          result.effect === "ask"
            ? yield* hooks.trigger("permission", "grant", { input, rules: result.rules, effect: "ask" })
            : undefined
        const effect = grant?.effect ?? result.effect
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (effect === "deny") {
              return yield* new BlockedError({
                rules: relevant(input, result.rules),
                permission: input.action,
                resources: input.resources,
                reason: result.message,
              })
            }
            if (effect === "allow") return
            const item = yield* create(
              request(input, result.message),
              input.agent,
              "issuing" in result ? result.issuing : undefined,
            )
            const event = wait(item, result.rules)
            return yield* Effect.gen(function* () {
              // Install settlement observation even if cancellation arrived while Asked was being published.
              yield* hooks.trigger("permission", "wait", event)
              yield* restore(event.wait)
            }).pipe(
              // Deliberate defect tunnel: leaves wrap execution in blanket `mapError`, which
              // must not convert a user's decline into model-facing tool output. The decline
              // resurfaces as a typed failure at SessionModelRequest.executeTool. A decline
              // WITH feedback (CorrectedError) intentionally stays typed so the leaf can turn
              // it into ToolFailure and the model continues.
              Effect.catchTags({
                "Permission.DeclinedError": (error) => Effect.die(error),
                "Permission.NoReplyError": (error) => Effect.die(error),
                "Permission.ResponseError": (error) => Effect.die(error),
              }),
              // A queued interruption can skip event.wait entirely, so its cleanup belongs outside restore.
              Effect.onInterrupt(() => event.interrupt),
              Effect.ensuring(
                Effect.sync(() => {
                  if (!item.claimed && pending.get(item.request.id) === item) pending.delete(item.request.id)
                }),
              ),
            )
          }),
        )
      }),
    )

    const assertNotDenied = Effect.fn("Permission.assertNotDenied")(function* (input: AssertInput) {
      const result = yield* evaluateInput(input)
      if (result.effect !== "deny") return
      return yield* new BlockedError({
        rules: relevant(input, result.rules),
        permission: input.action,
        resources: input.resources,
        reason: result.message,
      })
    })

    const allows = Effect.fn("Permission.allows")(function* (input: AssertInput) {
      if (closed) return false
      return (yield* evaluateInput(input)).effect === "allow"
    })

    const reply = Effect.fn("Permission.reply")((input: ReplyInput) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const existing = pending.get(input.requestID)
          if (!existing || existing.claimed) return yield* new NotFoundError({ requestID: input.requestID })
          if (input.reply === "session" && !existing.request.save?.length)
            return yield* new InvalidDecisionError({
              requestID: input.requestID,
              message: "This request has no reusable approval scope.",
            })
          const family =
            input.reply === "session"
              ? yield* root(existing.request.sessionID).pipe(
                  Effect.catchTag(
                    "Session.NotFoundError",
                    () =>
                      new InvalidDecisionError({
                        requestID: input.requestID,
                        message: "The conversation scope is unavailable.",
                      }),
                  ),
                )
              : undefined
          if (!claim(existing)) return yield* new NotFoundError({ requestID: input.requestID })
          if (family) {
            grants.add(family, existing.request.action, existing.request.save ?? [], yield* Clock.currentTimeMillis)
          }
          yield* respond(existing, input)

          if (input.reply === "reject") {
            for (const item of pending.values()) {
              if (item.request.sessionID !== existing.request.sessionID) continue
              if (!claim(item)) continue
              // Feedback applies to the whole batch, so parallel asks don't end the step.
              yield* respond(item, { ...input, requestID: item.request.id })
            }
            return
          }

          if ((input.reply !== "always" && input.reply !== "session") || !existing.request.save?.length) return

          for (const item of pending.values()) {
            if (
              family &&
              (yield* root(item.request.sessionID).pipe(
                Effect.catchTag("Session.NotFoundError", () => Effect.undefined),
              )) !== family
            )
              continue
            const result = yield* evaluateInput({ ...item.request, agent: item.agent }, { issuing: item.issuing }).pipe(
              Effect.catchTag("Session.NotFoundError", () => Effect.undefined),
            )
            if (result?.effect !== "allow") continue
            if (!claim(item)) continue
            yield* allow(item, input.reply === "session" ? "once" : "always")
          }
        }),
      ),
    )

    const list = Effect.fn("Permission.list")(function* () {
      return Array.from(pending.values(), (item) => item.request)
    })

    const get = Effect.fn("Permission.get")(function* (id: ID) {
      return pending.get(id)?.request
    })

    const forSession = Effect.fn("Permission.forSession")(function* (sessionID: SessionSchema.ID) {
      return Array.from(pending.values(), (item) => item.request).filter((request) => request.sessionID === sessionID)
    })

    return Service.of({ ask, assert, assertNotDenied, allows, reply, get, forSession, list, close, temporary })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Location.node,
    Agent.node,
    Database.node,
    SessionStore.node,
    PermissionSaved.node,
    PermissionTemporary.node,
    PluginHooks.node,
  ],
})
