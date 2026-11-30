// CP-ocp-111 composed with CP-ocp-102 (row 4). Once role profiles are on, `interlink_parent`'s own permission reads follow
// the model a request or a call runs on, as the native tool snapshot and the call-time permission check do: the request
// hook judges `interlink_parent` for the request's model, and the delegation check at entry judges `subagent` for the
// model the call was issued on. M is test/parent (every agent's default), N is test/other. Through the real graph
// (harness.ts); no provider is called. Every case has a confusable control on the other model.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { ProfileAgent } from "@opencode/core/acf/profiles/agent"
import { Agent } from "@opencode/core/agent"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { call, enabled, location, party, ref, scope, step, text, withDir, type Party } from "./harness"

type Rule = { readonly action: string; readonly resource: string; readonly effect: "allow" | "ask" | "deny" }
const interlink: Rule = { action: "interlink", resource: "*", effect: "allow" }
/** Partner-like: may delegate, to named agents only. */
const delegates: readonly Rule[] = [
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "subagent", resource: "associate", effect: "allow" },
]
const noDelegation: readonly Rule[] = [{ action: "subagent", resource: "*", effect: "deny" }]
const M = "test/parent"
const N = "test/other"

const config = {
  providers: { test: { models: { parent: {}, other: {} } } },
  agents: {
    principal: { mode: "primary", model: M, permissions: [interlink] },
    // May delegate on both models; a model rule turns messages to its parent off on N only.
    quiet: {
      mode: "subagent",
      model: M,
      permissions: delegates,
      model_permissions: { [N]: [{ action: "interlink_parent", resource: "*", effect: "deny" }] },
    },
    // May delegate on M; a model rule takes delegation away on N.
    narrow: {
      mode: "subagent",
      model: M,
      permissions: delegates,
      model_permissions: { [N]: [{ action: "subagent", resource: "*", effect: "deny" }] },
    },
    // May not delegate natively; a model rule lets it delegate to one agent on N.
    widened: {
      mode: "subagent",
      model: M,
      permissions: noDelegation,
      model_permissions: { [N]: [{ action: "subagent", resource: "associate", effect: "allow" }] },
    },
    associate: { mode: "subagent", model: M, permissions: noDelegation },
  },
  experimental: { interlink: { enabled: true }, acf_role_profiles: true },
}

/** A subagent session of `of`, its own tool registry included. No Job: a top-level parent takes the message as is. */
const child = Effect.fn("InterlinkTest.modelChild")(function* (of: Party, agent: string) {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({ parentID: of.session.id, agent: Agent.ID.make(agent), model: ref(M) })
  const scoped = yield* scope(session)
  const registry = yield* Tool.Service.pipe(Effect.provide(scoped))
  return { session, scoped, registry, agent } satisfies Party
})

/**
 * A request of the session on `model`: what the native snapshot offers under CP-102's central rules for that model
 * (as context.ts snapshots them) and what the session context hooks then send.
 */
const request = Effect.fn("InterlinkTest.modelRequest")(function* (from: Party, model: string) {
  const definition = yield* Agent.Service.use((agents) =>
    agents.resolve(Agent.ID.make(from.agent), { unfiltered: true }),
  ).pipe(Effect.provide(from.scoped))
  const session = yield* (yield* AcfInterlink.Service).session(from.session.id)
  const snapshot = yield* from.registry.snapshot(
    Permission.Policy.fromRules(ProfileAgent.permissions(definition!, ref(model), session?.permissions)),
  )
  const hooks = yield* PluginHooks.Service.pipe(Effect.provide(from.scoped))
  const event = yield* hooks.trigger("session", "context", {
    sessionID: from.session.id,
    agent: Agent.ID.make(from.agent),
    model: ref(model),
    system: [],
    messages: [],
    options: {},
    tools: Object.fromEntries(
      snapshot.definitions.map((definition) => [definition.name, { description: definition.description, input: {} }]),
    ),
  })
  return {
    offered: snapshot.definitions.map((definition) => definition.name),
    sent: Object.keys(event.tools),
  }
})

/** Calls `interlink_parent` from a response issued on `model`. */
const sendOn = (from: Party, model: string, prompt: string) =>
  Effect.gen(function* () {
    const messageID = yield* step(from.session.id, from.agent, model)
    return yield* call(from, "interlink_parent", { prompt }, { messageID })
  })

const ok = (result: { readonly error?: unknown }) => result.error === undefined

describe("CP-ocp-111 with CP-ocp-102 model rules", () => {
  enabled.live("the request hook judges interlink_parent for the request's model, as the call-time check does", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config)
        const principal = yield* party(where, "principal")
        const quiet = yield* child(principal, "quiet")
        const onM = yield* request(quiet, M)
        expect(onM.offered).toContain(InterlinkText.parentName)
        expect(onM.sent).toContain(InterlinkText.parentName)
        // On N the snapshot still offers it (it is keyed on delegation, which N leaves open); the hook removes it.
        const onN = yield* request(quiet, N)
        expect(onN.offered).toContain(InterlinkText.parentName)
        expect(onN.sent).not.toContain(InterlinkText.parentName)
        // A call issued on N from an older snapshot is refused by the same model's rule; on M it is sent.
        const refused = yield* sendOn(quiet, N, "on N")
        expect(ok(refused)).toBe(false)
        expect(text(refused)).toContain(InterlinkText.parent.refusal.parentDenied)
        const sent = yield* sendOn(quiet, M, "on M")
        expect(ok(sent)).toBe(true)
        expect(text(sent)).toContain("Accepted message")
      }),
    ),
  )

  enabled.live("delegation at entry is judged for the model the call was issued on, as presence is", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config)
        const principal = yield* party(where, "principal")
        // Delegation taken away on N: offered and sent on M only.
        const narrow = yield* child(principal, "narrow")
        expect((yield* request(narrow, M)).offered).toContain(InterlinkText.parentName)
        expect((yield* request(narrow, N)).offered).not.toContain(InterlinkText.parentName)
        const narrowN = yield* sendOn(narrow, N, "issued on N")
        expect(text(narrowN)).toContain(InterlinkText.parent.refusal.notDelegating)
        expect(ok(yield* sendOn(narrow, M, "issued on M"))).toBe(true)
        // Delegation given on N only: offered and sent on N only.
        const widened = yield* child(principal, "widened")
        expect((yield* request(widened, N)).offered).toContain(InterlinkText.parentName)
        expect((yield* request(widened, M)).offered).not.toContain(InterlinkText.parentName)
        expect(ok(yield* sendOn(widened, N, "issued on N"))).toBe(true)
        const widenedM = yield* sendOn(widened, M, "issued on M")
        expect(text(widenedM)).toContain(InterlinkText.parent.refusal.notDelegating)
        // A subagent that may delegate on neither model is offered nothing and refused on either.
        const associate = yield* child(principal, "associate")
        expect((yield* request(associate, N)).offered).not.toContain(InterlinkText.parentName)
        expect(text(yield* sendOn(associate, N, "no"))).toContain(InterlinkText.parent.refusal.notDelegating)
      }),
    ),
  )
})
