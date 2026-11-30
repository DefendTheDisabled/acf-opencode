// CP-ocp-102 late integration of C-3 at Interlink's reachability reads (CP-ocp-103 D-21/MF-06/OE-01; ISC 548). Once an
// agent has model rules, `reachable` answers for the model a turn runs on: an existing recipient's selected model
// (session.model, else P-2's native selection) and a new session's exact start model (the preflighted profile, else the
// raw model given, else the native selection). A holder's model switch closes its held tasks as an agent switch does.
// OFF and no-model-rule paths keep their native input. Through the real graph (harness.ts); no provider is called.
import { beforeEach, describe, expect, spyOn } from "bun:test"
import { Database as Native } from "bun:sqlite"
import { Effect, Exit, Fiber, Option, Stream } from "effect"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { ProfileIdentity } from "@opencode/core/acf/profiles/identity"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin/service"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import {
  allow,
  asked,
  call,
  configuration,
  enabled,
  eventually,
  execution,
  location,
  metadata,
  party,
  pendingAsks,
  ref,
  reply,
  scope,
  text,
  withDir,
  type Party,
} from "./harness"

const Table = InterlinkSql.InterlinkTable

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const deny = [{ action: "interlink", resource: "*", effect: "deny" as const }]
const profiles = [
  { alias: "one", model: "test/parent" },
  { alias: "two", model: "test/other" },
]
const principal = {
  ...configuration.agents.principal,
  permissions: [...allow, { action: "external_directory", resource: "*", effect: "allow" }],
}

/**
 * Role profiles on. Every target agent's native rules allow Interlink and its default model is test/parent (M);
 * test/other is N. `otherDenied` denies Interlink on N, `parentDenied` on M; the profiled pair does the same with
 * profiles one (M, the default) and two (N). `bashRuled` has a model rule that cannot concern Interlink.
 */
const ruled = (agents: Record<string, unknown> = {}) => ({
  ...configuration,
  experimental: { acf_role_profiles: true },
  providers: { test: { models: { parent: {}, other: {}, third: {} } } },
  agents: {
    ...configuration.agents,
    principal,
    otherDenied: {
      mode: "primary",
      model: "test/parent",
      permissions: allow,
      model_permissions: { "test/other": deny },
    },
    parentDenied: {
      mode: "primary",
      model: "test/parent",
      permissions: allow,
      model_permissions: { "test/parent": deny },
    },
    profiledOtherDenied: {
      mode: "primary",
      model: "test/parent",
      permissions: allow,
      model_profiles: profiles,
      model_permissions: { "test/other": deny },
    },
    profiledParentDenied: {
      mode: "primary",
      model: "test/parent",
      permissions: allow,
      model_profiles: profiles,
      model_permissions: { "test/parent": deny },
    },
    bashRuled: {
      mode: "primary",
      model: "test/parent",
      permissions: allow,
      model_permissions: { "test/other": [{ action: "bash", resource: "*", effect: "deny" }] },
    },
    // ISC 551 C4: a profile whose preflight fails ("gone": not served) while the native selection (M) is denied.
    profiledGone: {
      mode: "primary",
      permissions: allow,
      model_profiles: [
        { alias: "one", model: "test/parent" },
        { alias: "gone", model: "test/missing" },
      ],
      model_permissions: { "test/parent": deny },
    },
    // ISC 551 C4: a rule for a model this Location does not serve, while the native selection (M) is denied too.
    missingDenied: {
      mode: "primary",
      model: "test/parent",
      permissions: allow,
      model_permissions: { "test/missing": deny, "test/parent": deny },
    },
    ...agents,
  },
})

/** Role profiles on, but no agent with a model rule concerning Interlink: only `bashRuled`'s rule on another action. */
const unruled = {
  ...configuration,
  experimental: { acf_role_profiles: true },
  providers: { test: { models: { parent: {}, other: {}, third: {} } } },
  agents: {
    ...configuration.agents,
    principal,
    bashRuled: {
      mode: "primary",
      model: "test/parent",
      permissions: allow,
      model_permissions: { "test/other": [{ action: "bash", resource: "*", effect: "deny" }] },
    },
  },
}

/** The ruled agents, with Interlink switched off in their Location. */
const dark = () => {
  const value = ruled()
  return { ...value, experimental: { ...value.experimental, interlink: { enabled: false } } }
}

/** The same agents with role profiles off and no model rules: the native configuration. */
const native = {
  ...configuration,
  providers: { test: { models: { parent: {}, other: {}, third: {} } } },
  agents: { ...configuration.agents, principal },
}

const rows = Effect.fn("ModelRulesTest.rows")(function* () {
  const { db } = yield* Database.Service
  if (!(yield* InterlinkSql.exists(db))) return []
  return yield* db.select().from(Table).all().pipe(Effect.orDie)
})
const rowOf = (id: string) => rows().pipe(Effect.map((all) => all.find((item) => item.id === id)))
const sessionCount = Effect.fn("ModelRulesTest.sessions")(function* () {
  const { db } = yield* Database.Service
  return (yield* db.select({ id: SessionTable.id }).from(SessionTable).all().pipe(Effect.orDie)).length
})
const waiting = (sessionID: Session.ID) =>
  Session.Service.use((sessions) => sessions.inbox(sessionID)).pipe(
    Effect.map((items) =>
      items.flatMap((item) => (item.type === "synthetic" || item.type === "user" ? [item.payload.text] : [])),
    ),
  )

/** A top-level recipient on the given selected model (none: no session model), its Location loaded. */
const recipient = Effect.fn("ModelRulesTest.recipient")(function* (where: Location.Ref, agent: string, model?: string) {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({
    location: where,
    agent: Agent.ID.make(agent),
    ...(model === undefined ? {} : { model: ref(model) }),
  })
  yield* scope(session)
  return session
})

const task = (from: Party, sessionID: string, prompt = "do it") =>
  call(from, "interlink", { kind: "task", sessionID, prompt })

const start = (from: Party, project: string, agent: string, extra: Record<string, unknown> = {}) =>
  call(from, "interlink", { kind: "task", target_project: project, agent, prompt: "work", ...extra })

/** A call that must finish without raising an ask: one waiting on an ask would never finish on its own. */
const beforeAnyAsk = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  body.pipe(
    Effect.timeoutOption("5 seconds"),
    Effect.flatMap((result) =>
      Option.isSome(result) ? Effect.succeed(result.value) : Effect.die(new Error("the call waited on an ask")),
    ),
  )

const cannotReturn = (
  result: { readonly status: string; readonly output?: unknown; readonly error?: { readonly message?: string } },
  label: string,
) => {
  expect(result.status).toBe("error")
  expect(text(result)).toContain(`${label} cannot use Interlink, so it could never return a task`)
}

/** Rewrites a Location's configuration and rebuilds it with its plugins activated, as a configuration change does. */
const turn = Effect.fn("ModelRulesTest.turn")(function* (where: Location.Ref, config: unknown) {
  yield* location(where.directory, config)
  const locations = yield* LocationServiceMap.Service
  yield* locations.invalidate(LocationServiceMap.canonical(where))
  const scoped = locations.get(where)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(scoped))
  return scoped
})

describe("an existing recipient is judged on its selected model (C-3 at D-21)", () => {
  enabled.live("the Interlink caller catalog uses event.model for context/compaction/generate, not its default", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, ruled())
        const caller = yield* party(where, "principal")
        const agents = yield* Agent.Service.pipe(Effect.provide(caller.scoped))
        yield* agents.transform((editor) => {
          editor.update(Agent.ID.make("principal"), (agent) => {
            agent.model = ref("test/parent")
            agent.modelPermissions = {
              "test/other": [{ action: "interlink", resource: "otherDenied", effect: "deny" }],
            }
          })
          editor.update(Agent.ID.make("otherDenied"), (agent) => {
            agent.description = "Catalog target proof."
          })
        })
        const hooks = yield* PluginHooks.Service.pipe(Effect.provide(caller.scoped))
        for (const kind of ["context", "compaction", "generate"] as const) {
          for (const [model, visible] of [
            ["test/parent", true],
            ["test/other", false],
          ] as const) {
            const event = yield* hooks.trigger("session", kind, {
              sessionID: caller.session.id,
              agent: Agent.ID.make("principal"),
              model: ref(model),
              system: [],
              messages: [],
              options: {},
              tools: { interlink: { description: "native", input: {} } },
            })
            expect(event.tools.interlink?.description.includes("- otherDenied:")).toBe(visible)
          }
        }
      }),
    ),
  )

  enabled.live("selected N denied while the agent's default and native rules allow: refused; inverse accepted", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, ruled())
        const a = yield* party(where, "principal")
        // Selected N denies: refused before anything is asked or written (b622's raw native view accepted it).
        const n = yield* recipient(where, "otherDenied", "test/other")
        const before = (yield* rows()).length
        cannotReturn(yield* task(a, n.id), n.id)
        expect((yield* rows()).length).toBe(before)
        // Control: the same agent, selected on M, is reachable.
        const m = yield* recipient(where, "otherDenied", "test/parent")
        expect((yield* task(a, m.id)).status).toBe("completed")
        // Inverse pair: the agent's default model M denies, its selected N allows. Accepted on N; refused on M.
        const inverseN = yield* recipient(where, "parentDenied", "test/other")
        expect((yield* task(a, inverseN.id)).status).toBe("completed")
        const inverseM = yield* recipient(where, "parentDenied", "test/parent")
        cannotReturn(yield* task(a, inverseM.id), inverseM.id)
        // A message needs no return tool: still delivered to the N-selected recipient.
        expect((yield* call(a, "interlink", { kind: "message", sessionID: n.id, prompt: "fyi" })).status).toBe(
          "completed",
        )
      }),
    ),
  )

  enabled.live("with no session model, the agent's native selection decides, as P-2 reads it", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, ruled())
        const a = yield* party(where, "principal")
        // Instrument: these sessions really have no stored model, so the fallback is what is exercised.
        const unsetDenied = yield* recipient(where, "parentDenied")
        const unsetAllowed = yield* recipient(where, "otherDenied")
        expect(unsetDenied.model).toBeUndefined()
        expect(unsetAllowed.model).toBeUndefined()
        cannotReturn(yield* task(a, unsetDenied.id), unsetDenied.id)
        expect((yield* task(a, unsetAllowed.id)).status).toBe("completed")
      }),
    ),
  )

  enabled.live("the recheck after an ask reads the selected model fresh: a switch to N during the wait refuses", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(
          dir,
          ruled({
            principal: {
              ...principal,
              permissions: [
                { action: "interlink", resource: "*", effect: "ask" },
                { action: "external_directory", resource: "*", effect: "allow" },
              ],
            },
          }),
        )
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        // Refused before the caller is asked anything: a call that raised an ask would block here and time out.
        const n = yield* recipient(where, "otherDenied", "test/other")
        cannotReturn(yield* beforeAnyAsk(task(a, n.id, "never asked")), n.id)
        expect(yield* pendingAsks(a.scoped)).toEqual([])
        const b = yield* recipient(where, "otherDenied", "test/parent")
        const moving = yield* task(a, b.id, "moving").pipe(Effect.forkChild)
        const ask = yield* asked(a.scoped, "interlink")
        yield* sessions.switchModel({ sessionID: b.id, model: ref("test/other") })
        yield* reply(a.scoped, ask.id, "once")
        cannotReturn(yield* Fiber.join(moving), b.id)
        expect((yield* rows()).filter((item) => item.recipient_session === b.id)).toEqual([])
        // Control: a switch to a model that keeps the tool does not stop the task.
        const c = yield* recipient(where, "otherDenied", "test/parent")
        const staying = yield* task(a, c.id, "staying").pipe(Effect.forkChild)
        const second = yield* asked(a.scoped, "interlink")
        yield* sessions.switchModel({ sessionID: c.id, model: ref("test/third") })
        yield* reply(a.scoped, second.id, "once")
        expect((yield* Fiber.join(staying)).status).toBe("completed")
      }),
    ),
  )
})

describe("a new session is judged on exactly the model start creates it with (C-3 at P-3)", () => {
  enabled.live("requested profile N denied while default M allows: refused; N allowed while M denies: accepted", () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(home, ruled()), "principal")
          yield* party(yield* location(other, ruled()), "principal")
          const sessions = yield* Session.Service
          const before = yield* sessionCount()
          cannotReturn(
            yield* start(a, other, "profiledOtherDenied", { model_profile: "two" }),
            "agent profiledOtherDenied",
          )
          expect(yield* sessionCount()).toBe(before)
          // Proves N's rules decided, not M's (b622's default view, rendered on M, refused this one).
          const accepted = yield* start(a, other, "profiledParentDenied", { model_profile: "two" })
          expect(accepted.status).toBe("completed")
          expect((yield* sessions.get(Session.ID.make(metadata(accepted).recipient))).model).toMatchObject({
            providerID: "test",
            id: "other",
          })
          // The default profile is M ("one"): the same two agents invert.
          cannotReturn(yield* start(a, other, "profiledParentDenied"), "agent profiledParentDenied")
          expect((yield* start(a, other, "profiledOtherDenied")).status).toBe("completed")
        }),
      ),
    ),
  )

  enabled.live("an unprofiled agent is judged on the raw model given, else on its native selection", () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(home, ruled()), "principal")
          yield* party(yield* location(other, ruled()), "principal")
          const sessions = yield* Session.Service
          const before = yield* sessionCount()
          // Raw N denied while the default M allows: refused, nothing created.
          cannotReturn(yield* start(a, other, "otherDenied", { model: "test/other" }), "agent otherDenied")
          expect(yield* sessionCount()).toBe(before)
          // Raw N allowed while the default M denies: accepted, on N.
          const accepted = yield* start(a, other, "parentDenied", { model: "test/other" })
          expect(accepted.status).toBe("completed")
          expect((yield* sessions.get(Session.ID.make(metadata(accepted).recipient))).model).toMatchObject({
            providerID: "test",
            id: "other",
          })
          // No raw model: the agent's native selection (M).
          cannotReturn(yield* start(a, other, "parentDenied"), "agent parentDenied")
          expect((yield* start(a, other, "otherDenied")).status).toBe("completed")
        }),
      ),
    ),
  )

  enabled.live(
    "no substitute is judged (ISC 551 C4): a failed preflight or unusable raw model gets its precise refusal",
    () =>
      withDir((home) =>
        withDir((other) =>
          Effect.gen(function* () {
            const a = yield* party(yield* location(home, ruled()), "principal")
            yield* party(yield* location(other, ruled()), "principal")
            const before = yield* sessionCount()
            // Profile "gone" fails its preflight while the native selection (M) is denied: the preflight problem.
            const gone = yield* start(a, other, "profiledGone", { model_profile: "gone" })
            expect(gone.status).toBe("error")
            expect(text(gone)).toContain("missing")
            expect(text(gone)).not.toContain("cannot use Interlink")
            // Control: its default profile (M) is the model start would use, so it is judged, and refused.
            cannotReturn(yield* start(a, other, "profiledGone"), "agent profiledGone")
            // A raw model that does not parse, or that this project does not serve (and whose own rule would deny), with
            // the native selection denied too: the existing unavailable-model refusal, not noReturnTool.
            for (const model of ["not-a-model", "test/missing"]) {
              const result = yield* start(a, other, "missingDenied", { model })
              expect(result.status).toBe("error")
              expect(text(result)).toContain(`Model ${model} is not available in the target project.`)
              expect(text(result)).not.toContain("cannot use Interlink")
            }
            // Control: a served raw model is judged on its own rules (M denied).
            cannotReturn(yield* start(a, other, "missingDenied", { model: "test/parent" }), "agent missingDenied")
            expect(yield* sessionCount()).toBe(before)
          }),
        ),
      ),
  )

  enabled.live("after an ask the target is read again with the same raw model, beside the resource compare", () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const asking = {
            principal: {
              ...principal,
              permissions: [
                { action: "interlink", resource: "*", effect: "ask" },
                { action: "external_directory", resource: "*", effect: "allow" },
              ],
            },
          }
          const a = yield* party(yield* location(home, ruled(asking)), "principal")
          yield* party(yield* location(other, ruled()), "principal")
          const sessions = yield* Session.Service
          // The noReturnTool refusal still comes before the caller is asked anything, on both new-target paths.
          cannotReturn(
            yield* beforeAnyAsk(start(a, other, "profiledOtherDenied", { model_profile: "two" })),
            "agent profiledOtherDenied",
          )
          cannotReturn(
            yield* beforeAnyAsk(start(a, other, "otherDenied", { model: "test/other" })),
            "agent otherDenied",
          )
          expect(yield* pendingAsks(a.scoped)).toEqual([])
          const pending = yield* start(a, other, "parentDenied", { model: "test/other" }).pipe(Effect.forkChild)
          yield* reply(a.scoped, (yield* asked(a.scoped, "interlink")).id, "once")
          const accepted = yield* Fiber.join(pending)
          expect(accepted.status).toBe("completed")
          expect((yield* sessions.get(Session.ID.make(metadata(accepted).recipient))).model).toMatchObject({
            providerID: "test",
            id: "other",
          })
        }),
      ),
    ),
  )

  enabled.live("an incompatible role-profile generation still refuses as unreachable, not as a defect", () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(home, ruled()), "principal")
          // Registered while compatible; then a model key with a variant, which is refused configuration: the whole
          // generation shows deny-all views and its central resolver refuses.
          const where = (yield* party(yield* location(other, ruled()), "principal")).session.location
          const scoped = yield* turn(
            where,
            ruled({ broken: { mode: "primary", model_permissions: { "test/parent#fast": deny } } }),
          )
          // Instrument: the generation really is incompatible, and `get` renders the deny-all view.
          const resolved = yield* Agent.Service.use((agents) => agents.resolve("otherDenied")).pipe(
            Effect.provide(scoped),
            Effect.exit,
          )
          expect(Exit.isFailure(resolved)).toBe(true)
          const view = yield* Agent.Service.use((agents) => agents.get(Agent.ID.make("otherDenied"))).pipe(
            Effect.provide(scoped),
          )
          expect(view?.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }])
          const before = yield* sessionCount()
          cannotReturn(yield* start(a, other, "otherDenied", { model: "test/parent" }), "agent otherDenied")
          expect(yield* sessionCount()).toBe(before)
        }),
      ),
    ),
  )
})

describe("a model switch closes held tasks as an agent switch does (2.7, OE-01)", () => {
  for (const [name, config, recipientAgent, extraLookup] of [
    ["off", native, "principal", false],
    ["on without Interlink model rules", unruled, "principal", false],
    ["ruled positive", ruled(), "otherDenied", true],
  ] as const)
    enabled.live(`a known close gates model-name lookup in memory: ${name}`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config)
          const a = yield* party(where, "principal")
          const holder = yield* recipient(where, recipientAgent, "test/parent")
          const held = metadata(yield* task(a, holder.id)).id
          const scoped = yield* scope(holder)
          const agents = yield* Agent.Service.pipe(Effect.provide(scoped))
          const select = spyOn(agents, "select")
          yield* Effect.addFinalizer(() => Effect.sync(() => select.mockRestore()))
          yield* (yield* AcfInterlink.Service).replyTool(holder.id, false)
          expect((yield* rowOf(held))?.state).toBe("closed")
          expect(select.mock.calls.length > 0).toBe(extraLookup)
          const notices = yield* waiting(a.session.id)
          expect(notices.some((value) => value.includes(`Task ${held} is closed`))).toBe(true)
          expect(notices.some((value) => value.includes(" on test/parent"))).toBe(extraLookup)
        }),
      ),
    )

  enabled.live("a switch to a model without the tool closes held tasks once and tells the caller; else none", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, ruled())
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const b = yield* recipient(where, "otherDenied", "test/parent")
        const c = yield* recipient(where, "otherDenied", "test/parent")
        const held = metadata(yield* task(a, b.id, "held by b")).id
        const kept = metadata(yield* task(a, c.id, "held by c")).id
        // Control first: committed events are handled in order, so once b's close is seen, c's switch was handled.
        yield* sessions.switchModel({ sessionID: c.id, model: ref("test/third") })
        yield* sessions.switchModel({ sessionID: b.id, model: ref("test/other") })
        yield* eventually(rowOf(held).pipe(Effect.map((row) => row?.state === "closed")))
        expect((yield* rowOf(held))!.reason).toBe("no return tool")
        expect((yield* rowOf(kept))!.state).toBe("open")
        yield* eventually(waiting(a.session.id).pipe(Effect.map((texts) => texts.length > 0)))
        // Switching again finds nothing open: no second notice.
        yield* sessions.switchModel({ sessionID: b.id, model: ref("test/parent") })
        yield* sessions.switchModel({ sessionID: b.id, model: ref("test/other") })
        yield* Effect.sleep("50 millis")
        // OE-01's notice, naming the selected model its model rules were judged on (ISC 551 C3), exactly once.
        expect(
          (yield* waiting(a.session.id)).filter((item) =>
            item.includes(
              `Task ${held} is closed: its recipient session now runs agent "otherDenied" on test/other, which cannot use Interlink, so it cannot return the task.`,
            ),
          ),
        ).toHaveLength(1)
        expect((yield* waiting(a.session.id)).filter((item) => item.includes(`Task ${held} is closed`))).toHaveLength(1)
        expect((yield* waiting(a.session.id)).some((item) => item.includes(kept))).toBe(false)
        expect((yield* rowOf(kept))!.state).toBe("open")
      }),
    ),
  )

  enabled.live(
    "a holder without Interlink model rules keeps the native notice byte-for-byte, even among ruled agents",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, ruled())
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const u = yield* recipient(where, "principal", "test/parent")
          const id = metadata(yield* task(a, u.id)).id
          yield* sessions.switchAgent({ sessionID: u.id, agent: Agent.ID.make("plain") })
          yield* eventually(rowOf(id).pipe(Effect.map((row) => row?.state === "closed")))
          yield* eventually(waiting(a.session.id).pipe(Effect.map((texts) => texts.length > 0)))
          // The pre-C3 text, written out: unchanged bytes for an unruled holder.
          const native = `Task ${id} is closed: its recipient session now runs agent "plain", which cannot use Interlink, so it cannot return the task.`
          expect((yield* waiting(a.session.id)).filter((item) => item.includes(native))).toHaveLength(1)
          expect((yield* waiting(a.session.id)).some((item) => item.includes(" on test/"))).toBe(false)
        }),
      ),
  )

  enabled.live("a close a send decided names the ruled holder's selected model too (reply tool given the answer)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, ruled())
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const b = yield* recipient(where, "otherDenied", "test/parent")
        const held = metadata(yield* task(a, b.id, "held")).id
        // No watched event: the holder's own session rules now deny Interlink, so the next send finds it unreachable
        // and passes that answer to the reply-tool check, which closes what b holds.
        yield* sessions.setPermissions({ sessionID: b.id, permissions: deny })
        cannotReturn(yield* task(a, b.id, "refused"), b.id)
        yield* eventually(rowOf(held).pipe(Effect.map((row) => row?.state === "closed")))
        yield* eventually(waiting(a.session.id).pipe(Effect.map((texts) => texts.length > 0)))
        expect(
          (yield* waiting(a.session.id)).filter((item) =>
            item.includes(
              `Task ${held} is closed: its recipient session now runs agent "otherDenied" on test/parent, which cannot use Interlink, so it cannot return the task.`,
            ),
          ),
        ).toHaveLength(1)
      }),
    ),
  )
})

describe("a model switch's watcher reads nothing unless its own Location is on and ruled (ISC 551 C1, user0963)", () => {
  const interlink = (statement: string) => statement.includes("_acf_interlink")
  // Native services read their `kv` caches (models.dev, well-known config, repository cache) on their own timers and
  // first uses, whatever the event: that table is outside the comparison, which concerns what a switch causes.
  const background = (statement: string) => /from "kv"/.test(statement)
  /** The SQL prepared while one model switch is published and its subscribers have had time to act on it. */
  const switching = (sessionID: Session.ID, model: string) =>
    traced(
      Effect.gen(function* () {
        yield* Session.Service.use((sessions) => sessions.switchModel({ sessionID, model: ref(model) }))
        yield* Effect.sleep("150 millis")
      }),
    ).pipe(Effect.map((run) => run.all))

  enabled.live(
    "flag off, no Interlink rule, Interlink off: the native event's SQL only; a ruled holder reads and closes",
    () =>
      withDir((home) =>
        withDir((ruledDir) =>
          withDir((flagOff) =>
            withDir((noRules) =>
              withDir((darkDir) =>
                Effect.gen(function* () {
                  const { db } = yield* Database.Service
                  const a = yield* party(yield* location(home, native), "principal")
                  const holder = yield* recipient(yield* location(ruledDir, ruled()), "otherDenied", "test/parent")
                  const off = yield* recipient(yield* location(flagOff, native), "principal", "test/parent")
                  const plain = yield* recipient(yield* location(noRules, unruled), "bashRuled", "test/parent")
                  const dimmed = yield* recipient(yield* location(darkDir, dark()), "otherDenied", "test/parent")
                  // The published event carries no location of its own (Session.switchModel passes none, and this fiber
                  // has no ambient Location); delivery to the holder's Location is the Bus's owner routing.
                  const seen = yield* (yield* Bus.Service)
                    .subscribe(SessionEvent.ModelSelected)
                    .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild)
                  yield* Effect.sleep("20 millis")
                  // Instrument baseline, before Interlink's table exists: a ruled holder's switch, which nothing of
                  // Interlink's can read for yet, prepares only the native event's own statements. A first switch
                  // warms native first-use reads; the second is the baseline.
                  expect(yield* InterlinkSql.exists(db)).toBe(false)
                  yield* switching(holder.id, "test/third")
                  const [event] = Array.from(yield* Fiber.join(seen))
                  expect(event?.data.sessionID).toBe(holder.id)
                  expect(event?.location).toBeUndefined()
                  const baseline = yield* switching(holder.id, "test/parent")
                  expect(baseline.filter(interlink)).toEqual([])
                  // The instrument sees the native commit itself (the event's sequence row).
                  expect(baseline.some((statement) => statement.includes("event_sequence"))).toBe(true)
                  const nativeStatements = new Set(baseline)
                  // The table and an open task held by the off and unruled subjects, so a read would find something.
                  const offTask = metadata(yield* task(a, off.id)).id
                  const plainTask = metadata(yield* task(a, plain.id)).id
                  const ruledTask = metadata(yield* task(a, holder.id)).id
                  expect(yield* InterlinkSql.exists(db)).toBe(true)
                  // Flag off; flag on with no rule concerning Interlink; Interlink off in a ruled Location. The ruled
                  // Location stays loaded throughout: its own watcher never sees these sessions' events.
                  for (const subject of [off, plain, dimmed]) {
                    const run = yield* switching(subject.id, "test/other")
                    expect(run.filter(interlink)).toEqual([])
                    expect(
                      run.filter((statement) => !nativeStatements.has(statement) && !background(statement)),
                    ).toEqual([])
                  }
                  expect((yield* rowOf(offTask))!.state).toBe("open")
                  expect((yield* rowOf(plainTask))!.state).toBe("open")
                  // Positive: the same switch on the ruled holder reads what it holds and closes it, telling its caller
                  // once, so the instrument is not blind.
                  const positive = yield* traced(
                    Effect.gen(function* () {
                      yield* Session.Service.use((sessions) =>
                        sessions.switchModel({ sessionID: holder.id, model: ref("test/other") }),
                      )
                      yield* eventually(rowOf(ruledTask).pipe(Effect.map((row) => row?.state === "closed")))
                    }),
                  )
                  expect(positive.all.some(interlink)).toBe(true)
                  expect((yield* rowOf(ruledTask))!.reason).toBe("no return tool")
                  yield* eventually(waiting(a.session.id).pipe(Effect.map((texts) => texts.length > 0)))
                  expect(
                    (yield* waiting(a.session.id)).filter((item) => item.includes(`Task ${ruledTask} is closed`)),
                  ).toHaveLength(1)
                }),
              ),
            ),
          ),
        ),
      ),
  )
})

/** The SQL statements the process prepares while `body` runs (bun:sqlite's `query`). */
const traced = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const seen: string[] = []
    const prototype = Native.prototype as unknown as { query: (sql: string) => unknown }
    const original = prototype.query
    prototype.query = function (this: unknown, sql: string) {
      seen.push(sql)
      return original.call(this, sql)
    }
    const value = yield* body.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          prototype.query = original
        }),
      ),
    )
    return { value, all: seen }
  })

/**
 * What one reachability read hands the tool snapshot, which central resolvers it calls, the SQL it prepares and
 * whether it builds a Location: the instrument for ISC 548 condition 2.
 */
const observe = <A, E, R>(where: Location.Ref, body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const scoped = locations.get(where)
    const registry = yield* Tool.Service.pipe(Effect.provide(scoped))
    const agents = yield* Agent.Service.pipe(Effect.provide(scoped))
    // The Location's own native model catalog: what P-2's selection must be handed, and whose reads an OFF path owes none.
    const models = yield* Model.Service.pipe(Effect.provide(scoped))
    const snapshot = spyOn(registry, "snapshot")
    const resolve = spyOn(agents, "resolve")
    const selected = spyOn(ProfileIdentity, "selected")
    const available = spyOn(models, "available")
    const fallback = spyOn(models, "default")
    const built = (yield* locations.keys).length
    // Read before restoring: restoring a spy clears what it recorded.
    const recorded = {
      snapshots: [] as unknown[],
      resolved: 0,
      selected: 0,
      selectedWith: [] as unknown[],
      modelReads: 0,
      models: models as unknown,
    }
    const run = yield* traced(body).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          recorded.snapshots = snapshot.mock.calls.map((args) => {
            const policy = args[0]
            // Keep comparing the complete ordered rules; a non-flat policy will not satisfy those assertions.
            return policy?._tag === "rules" ? policy.rules : policy
          })
          recorded.resolved = resolve.mock.calls.length
          recorded.selected = selected.mock.calls.length
          recorded.selectedWith = selected.mock.calls.map((args) => args[1])
          recorded.modelReads = available.mock.calls.length + fallback.mock.calls.length
          snapshot.mockRestore()
          resolve.mockRestore()
          selected.mockRestore()
          available.mockRestore()
          fallback.mockRestore()
        }),
      ),
    )
    return {
      value: run.value,
      sql: run.all,
      ...recorded,
      built: (yield* locations.keys).length - built,
    }
  })

describe("OFF and no-model-rule paths keep their native snapshot input (ISC 548 condition 2)", () => {
  enabled.live("existing and new targets: equal native input, no central model resolution, no SQL, no Location", () =>
    withDir((off) =>
      withDir((on) =>
        Effect.gen(function* () {
          const service = yield* AcfInterlink.Service
          const cases = [
            { dir: off, config: native, agent: "principal" },
            { dir: on, config: ruled(), agent: "principal" },
            { dir: on, config: ruled(), agent: "bashRuled" },
          ]
          for (const item of cases) {
            const where = yield* location(item.dir, item.config)
            const target = yield* recipient(where, item.agent, "test/other")
            const scoped = (yield* LocationServiceMap.Service).get(where)
            const definition = yield* Agent.Service.use((agents) => agents.select(Agent.ID.make(item.agent))).pipe(
              Effect.provide(scoped),
            )
            const view = yield* Agent.Service.use((agents) => agents.get(Agent.ID.make(item.agent))).pipe(
              Effect.provide(scoped),
            )
            const existing = yield* observe(where, service.reachable(target))
            expect(existing.value).toBe(true)
            expect(existing.snapshots).toEqual([
              Permission.merge(definition.info!.permissions, target.permissions ?? []),
            ])
            expect([existing.resolved, existing.selected, existing.built]).toEqual([0, 0, 0])
            // No model-catalog lookup at all on the native path (user0963 item 2).
            expect(existing.modelReads).toBe(0)
            expect(existing.sql).toEqual([])
            const fresh = yield* observe(
              where,
              service.catalog(where, Agent.ID.make(item.agent), undefined, "test/other"),
            )
            expect(fresh.value.reachable).toBe(true)
            expect(fresh.snapshots).toEqual([view!.permissions])
            expect([fresh.resolved, fresh.selected, fresh.built]).toEqual([0, 0, 0])
          }
        }),
      ),
    ),
  )

  enabled.live("confusable control: a model rule concerning Interlink changes the input and reads the selection", () =>
    withDir((on) =>
      Effect.gen(function* () {
        const service = yield* AcfInterlink.Service
        const where = yield* location(on, ruled())
        const target = yield* recipient(where, "otherDenied")
        const scoped = (yield* LocationServiceMap.Service).get(where)
        const definition = (yield* Agent.Service.use((agents) => agents.select(Agent.ID.make("otherDenied"))).pipe(
          Effect.provide(scoped),
        )).info!
        const existing = yield* observe(where, service.reachable(target))
        expect(existing.value).toBe(true)
        // P-2's selection was read (no session model): test/parent, whose rules add nothing to the native ones. The
        // resolver was handed the recipient Location's own native Model.Service, and read it (user0963 item 2).
        expect(existing.selected).toBe(1)
        expect(existing.selectedWith).toHaveLength(1)
        expect(existing.selectedWith[0]).toBe(existing.models)
        expect(existing.modelReads).toBeGreaterThan(0)
        expect(existing.snapshots).toEqual([definition.permissions])
        expect(existing.built).toBe(0)
        const onN = yield* recipient(where, "otherDenied", "test/other")
        const denied = yield* observe(where, service.reachable(onN))
        expect(denied.value).toBe(false)
        expect(denied.snapshots).toEqual([[...definition.permissions, ...deny]])
        expect(denied.selected).toBe(0)
        const fresh = yield* observe(
          where,
          service.catalog(where, Agent.ID.make("otherDenied"), undefined, "test/other"),
        )
        expect(fresh.value.reachable).toBe(false)
        expect(fresh.snapshots).toEqual([[...definition.permissions, ...deny]])
        expect([fresh.resolved, fresh.selected, fresh.built]).toEqual([1, 0, 0])
        // SQL: with a stored session model the read prepares exactly the native read's statements. Without one, P-2's
        // native selection reads the model catalog's credentials: the same statement P-2's own read (`identify`, which
        // every send runs first) prepares, and nothing else.
        const nativeRun = yield* observe(where, service.reachable(yield* recipient(where, "principal", "test/other")))
        expect(denied.sql).toEqual(nativeRun.sql)
        const added = existing.sql.filter((statement) => !nativeRun.sql.includes(statement))
        expect(added.length).toBeGreaterThan(0)
        expect(added.every((statement) => statement.includes('from "credential"'))).toBe(true)
        const p2 = yield* observe(where, service.identify(target))
        expect(p2.sql).toEqual(expect.arrayContaining(added))
      }),
    ),
  )
})
