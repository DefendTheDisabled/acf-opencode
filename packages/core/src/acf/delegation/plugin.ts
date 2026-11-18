export * as AcfDelegation from "./plugin.js"

import { Message, ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Context as EffectContext, Effect, Predicate, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { AttachedReturn } from "../../session/attached-return.js"
import { SessionSchema } from "../../session/schema.js"
import { SubagentJob } from "../../session/subagent-job.js"
import type { Tool } from "../../tool.js"
import { SubagentTool } from "../../tool/plugin/subagent.js"
import { DelegationBudget } from "./budget.js"
import { DelegationProfile } from "./profile.js"
import { DelegationText } from "./text.js"

// ACF delegation governance (CP-ocp-055). Adapts upstream's `subagent` tool from outside, leaving its file untouched:
// - InputGuard runs before Core's input repair and refuses the obsolete `background` key, which repair would
//   otherwise silently drop once the adapted schema no longer declares it.
// - Plugin, registered right after SubagentTool.Plugin, replaces the tool's model-visible schema and description and
//   wraps its execution: target-owned model profiles, the per-turn fresh-delegation budget and `async`. Upstream's
//   own execution still checks depth, permission and ownership, then creates or resumes the child.

const name = SubagentTool.name

/** Metadata key on a child's admitted resume prompt marking the caller's explicit model choice (CP-ocp-053 C-9). */
export const SELECTION_KEY = "task_model_selection"

/**
 * One subagent call's explicit model choice, carried down that call's fiber to the child's prompt hook (CP-ocp-053
 * C-9, P-22). It belongs to the call: no other caller's prompt can see it, it ends with the call, and it crosses
 * Locations because providing a Location's services leaves it in place.
 */
interface Carrier {
  child: string | undefined
  used: boolean
}
const Selection = EffectContext.Reference<Carrier | undefined>("@opencode/AcfDelegation/Selection", {
  defaultValue: () => undefined,
})

export const Input = Schema.Struct({
  agent: Schema.String.annotate({ description: DelegationText.field.agent }),
  description: SubagentTool.Input.fields.description,
  prompt: SubagentTool.Input.fields.prompt,
  model: Schema.optionalKey(Schema.String).annotate({ description: DelegationText.field.model }),
  sessionID: Schema.optionalKey(SessionSchema.ID).annotate({ description: DelegationText.field.sessionID }),
  async: Schema.optionalKey(Schema.Boolean).annotate({ description: DelegationText.field.async }),
  model_profile: Schema.optionalKey(Schema.String).annotate({ description: DelegationText.field.model_profile }),
})
export type Input = typeof Input.Type

const fail = (message: string) => Effect.fail(new ToolFailure({ message }))

/** Whether a tool input's root object (or the JSON string Core's repair would parse) has its own `background` key. */
const carriesBackground = (input: unknown) => {
  const root = typeof input === "string" ? parse(input) : input
  return Predicate.isObject(root) && Object.hasOwn(root, "background")
}
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export const InputGuard = {
  id: "acf.delegation.guard",
  effect: (ctx: Context) =>
    ctx.tool.hook("execute.before", (event) =>
      event.tool === name && carriesBackground(event.input) ? fail(DelegationText.refusal.background) : Effect.void,
    ),
}

export const Plugin = {
  id: DelegationProfile.pluginID,
  effect: Effect.fn("AcfDelegation.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const models = yield* Model.Service
    const config = yield* Config.Service
    const subagents = yield* SubagentJob.Service
    const budget = DelegationBudget.make()

    // A Session reads back an unset variant as "default", which the runner treats as no variant
    // (session/info.ts; model-resolver.ts), so "default" needs no catalog entry.
    const available = Effect.fnUntraced(function* (model: Model.Ref) {
      const found = (yield* models.available()).find(
        (item) => item.providerID === model.providerID && item.id === model.id,
      )
      if (found === undefined) return false
      return (
        model.variant === undefined ||
        model.variant === "default" ||
        found.variants.some((variant) => variant.id === model.variant)
      )
    })

    // Decide everything that can refuse before any effect. Returns the upstream input, the budget slot to reserve
    // and what to record when the child commits. Reservation itself happens in `execute`.
    const govern = Effect.fnUntraced(function* (input: Input, context: Tool.Context) {
      const upstream = {
        agent: input.agent,
        description: input.description,
        prompt: input.prompt,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
        ...(input.async === undefined ? {} : { background: input.async }),
      }
      const passthrough = { upstream, slot: undefined, cap: undefined, record: undefined }
      const selected = yield* agents.select(Agent.ID.make(input.agent))
      const target = selected.info
      // Unknown and primary targets, and children the caller does not own, are upstream's to refuse.
      if (target === undefined || target.mode === "primary") return passthrough
      const existing =
        input.sessionID === undefined
          ? undefined
          : yield* sessions.get(input.sessionID).pipe(Effect.orElseSucceed(() => undefined))
      if (input.sessionID !== undefined && existing?.parentID !== context.sessionID) return passthrough

      const profiles = target.modelProfiles ?? []
      const aliases = profiles.map((profile) => profile.alias)
      if (profiles.length > 0 && input.model !== undefined)
        return yield* fail(DelegationText.refusal.rawModel(target.id, aliases))

      // Budget precheck: only a subagent caller, only fresh delegations.
      const caller = yield* agents.resolve(context.agent)
      const cap = caller?.taskBudget
      const parent =
        existing === undefined && cap !== undefined
          ? yield* sessions.get(context.sessionID).pipe(Effect.orElseSucceed(() => undefined))
          : undefined
      const nested = parent?.parentID !== undefined && cap !== undefined
      if (nested && cap === 0) return yield* fail(DelegationText.refusal.budgetZero(context.agent))
      const turn = nested ? yield* DelegationBudget.turn(sessions, context.sessionID, context.messageID) : undefined
      const slot = turn === undefined ? undefined : { caller: context.sessionID, turn }
      if (nested) {
        if (slot === undefined) return yield* fail(DelegationText.refusal.turn)
        const used = budget.used(slot)
        if (used >= cap) return yield* fail(DelegationText.refusal.budgetExhausted(used, cap))
      }

      const stored = existing === undefined ? undefined : yield* DelegationProfile.read(ctx.storage, existing.id)
      const active =
        existing?.agent === undefined
          ? undefined
          : existing.agent === target.id
            ? selected
            : yield* agents.select(existing.agent)
      const sameTarget = existing?.agent === target.id || (active?.info !== undefined && active.id === target.id)
      const recorded =
        stored?.type !== "record"
          ? undefined
          : stored.record.agent === existing?.agent
            ? active
            : stored.record.agent === target.id
              ? selected
              : yield* agents.select(Agent.ID.make(stored.record.agent))
      // A declared-but-broken retirement is not evidence that an existing record is absent and P7 may guess anew.
      const unresolved = recorded?.reason ?? active?.reason
      if (
        existing !== undefined &&
        stored?.type === "record" &&
        stored.record.agent !== existing.agent &&
        stored.record.parentID === existing.parentID &&
        unresolved !== undefined
      )
        return yield* fail(unresolved)
      // Compare only prospective target identity. Keep the ORIGINAL record/full model/parent/explicitness as custody.
      const bound =
        existing !== undefined &&
        stored?.type === "record" &&
        DelegationProfile.bound(
          recorded?.info === undefined ? stored.record : { ...stored.record, agent: recorded.id },
          { agent: active?.info === undefined ? existing.agent : active.id, parentID: existing.parentID },
        )
      // A child with a profile history stays governed even if its target's profile list has since been removed: the
      // resolver refuses an idle one, and a running one only takes an omitted-profile prompt on its recorded model
      // (P6), so a raw model never unlocks ungoverned execution.
      const history = stored?.type === "invalid" || bound
      const governed = profiles.length > 0 || history
      const decision = !governed
        ? undefined
        : DelegationProfile.resolve({
            target: {
              id: target.id,
              profiles,
              ...(selected.profile === undefined ? {} : { default: selected.profile }),
            },
            named: input.model_profile,
            existing:
              existing === undefined || stored === undefined
                ? undefined
                : {
                    id: existing.id,
                    model: existing.model,
                    running: (yield* sessions.active).has(existing.id),
                    stored,
                    bound,
                  },
          })

      // P8: a profile-governed child keeps its target agent.
      if (existing !== undefined && !sameTarget) {
        const keeps =
          governed ||
          (existing.agent !== undefined && ((yield* agents.get(existing.agent))?.modelProfiles?.length ?? 0) > 0)
        if (keeps) return yield* fail(DelegationText.refusal.target(existing.id, target.id))
      }
      if (decision?.type === "refuse") return yield* fail(decision.message)
      // Reached only with no listed profiles (a listed one refused above): a running recorded child's P6 supplement.
      if (history && input.model !== undefined) return yield* fail(DelegationText.refusal.rawModel(target.id, aliases))
      if (!governed && input.model_profile !== undefined)
        return yield* fail(DelegationText.refusal.unprofiled(target.id))
      // Preflight the profile the child will run on, whether or not upstream must switch to it (v1 preflightProfile).
      if (decision?.type === "select" && !(yield* available(decision.model)))
        return yield* fail(DelegationText.refusal.unavailable(target.id, decision.alias))
      const pass = decision?.pass ?? (existing?.agent !== target.id && sameTarget ? existing?.model : undefined)

      return {
        upstream: {
          ...upstream,
          ...(pass === undefined ? {} : { model: DelegationProfile.format(pass) }),
        },
        slot,
        cap,
        record:
          decision === undefined
            ? undefined
            : {
                target: target.id,
                alias: decision.alias,
                model: decision.model,
                explicit: decision.explicit,
                previous: decision.previous,
              },
      }
    })

    // CP-ocp-066 C-1: with the attached-return switch, a running result is ACF's receipt for its kind, in the result
    // envelope that names the subagent's sessionID. The structured output keeps its sessionID and running status.
    const receipt = <A extends DelegationText.ToolResult>(result: A) =>
      config
        .entries()
        .pipe(
          Effect.map((entries) => (AttachedReturn.enabledIn(entries) ? DelegationText.withReceipt(result) : result)),
        )

    yield* ctx.tool.transform((editor) =>
      editor.update(name, (tool) => {
        const original = tool.execute
        tool.input = Input
        tool.description = DelegationText.description
        tool.execute = (input: Input, context: Tool.Context) =>
          // Only the hand-off from reserving a budget slot to installing its release is uninterruptible: an interrupt
          // there would leave a pending slot charged with no child. Governance and upstream's execution (permission
          // waits, record I/O, the foreground run) stay interruptible.
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const governed = yield* restore(govern(input, context))
              const slot = governed.slot
              if (slot !== undefined && governed.cap !== undefined && !budget.reserve(slot, governed.cap))
                return yield* fail(DelegationText.refusal.budgetExhausted(budget.used(slot), governed.cap))
              const state = { committed: false }
              // The caller chose the child's model: a named profile, or its own raw `model` for a target with no
              // listed profiles. Never the governed default, which no caller chose (CP-ocp-053 §3.5.4).
              const carrier: Carrier | undefined =
                governed.record?.explicit === true || input.model !== undefined
                  ? { child: undefined, used: false }
                  : undefined
              // Upstream reports the child once, after creating or switching it and before prompting it.
              const progress = (update: Tool.Metadata) =>
                Effect.gen(function* () {
                  if (carrier !== undefined && carrier.child === undefined && typeof update.sessionID === "string")
                    carrier.child = update.sessionID
                  if (!state.committed && typeof update.sessionID === "string") {
                    yield* Effect.sync(() => {
                      state.committed = true
                      if (slot !== undefined) budget.consume(slot)
                    })
                    const record = governed.record
                    if (record !== undefined) {
                      const now = Date.now()
                      const lastExplicitAt = record.explicit ? now : record.previous?.lastExplicitAt
                      yield* DelegationProfile.write(ctx.storage, update.sessionID, {
                        version: 1,
                        alias: record.alias,
                        model: record.model,
                        agent: record.target,
                        parentID: context.sessionID,
                        selectedAt: now,
                        ...(lastExplicitAt === undefined ? {} : { lastExplicitAt }),
                      })
                    }
                  }
                  yield* context.progress(update)
                })
              const run = original(governed.upstream, { ...context, progress })
              return yield* restore(carrier === undefined ? run : Effect.provideService(run, Selection, carrier)).pipe(
                Effect.onExit(() =>
                  Effect.sync(() => {
                    if (!state.committed && slot !== undefined) budget.release(slot)
                  }),
                ),
                Effect.flatMap(receipt),
              )
            }),
          )
      }),
    )

    // Owns the whole description: upstream's hook (registered earlier) appends its own catalog; this replaces it.
    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent, { model: event.model, permissionsOnly: true })
        if (!selected) return
        const entries = (yield* agents.list())
          .filter(
            (agent) =>
              agent.mode !== "primary" &&
              !agent.hidden &&
              Permission.evaluate(name, agent.id, selected.permissions).effect !== "deny",
          )
          .toSorted((a, b) => a.id.localeCompare(b.id))
          .map((agent) => ({
            id: agent.id,
            description: agent.description,
            profiles: agent.modelProfiles?.map((profile) => ({ alias: profile.alias, modelID: profile.model.id })),
            modelID: agent.model?.id,
          }))
        tool.description = DelegationText.withCatalog(entries, AttachedReturn.enabledIn(yield* config.entries()))
      })
    yield* ctx.session.hook("context", hook)
    // CP-ocp-066 C-1: the protocol's status line, on primary requests only, recomputed each request from the stored run.
    // Under refuse the runner stores the same line instead, once per attachment epoch (runner/llm.ts, `attached-zero:`).
    yield* ctx.session.hook("context", (event) =>
      Effect.gen(function* () {
        if (!Array.isArray(event.tail)) return
        if (event.notices?.requestOnly === "refuse") return
        if (!AttachedReturn.enabledIn(yield* config.entries())) return
        if (yield* subagents.zero(event.sessionID)) event.tail.push(Message.user(DelegationText.STATUS))
      }),
    )
    // Marks the admitted resume prompt of the call that chose the child's model explicitly, once, for that child only.
    yield* ctx.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        const carrier = yield* Selection
        if (carrier === undefined || carrier.used || carrier.child !== event.sessionID) return
        carrier.used = true
        event.metadata = { ...event.metadata, [SELECTION_KEY]: true }
      }),
    )
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
