// CP-ocp-103 §2.3 send step 1, §2.11 and proofs 16/17: profile resources, fail-closed unknown profiles, the recheck
// after an ask, cold targets (sent to after a load; listed without one) and a target whose activation is held.
import { beforeEach, describe, expect, test } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, RcMap } from "effect"
import { InterlinkIdentity } from "@opencode/core/acf/interlink/identity"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import {
  allow,
  call,
  configuration,
  enabled,
  eventually,
  execution,
  location,
  party,
  pendingAsks,
  ref,
  text,
  withDir,
  type Party,
} from "./harness"
import { reload } from "./user-tasks-harness"

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const profiled = (sender: unknown[]) => ({
  agents: {
    ...configuration.agents,
    principal: { ...configuration.agents.principal, permissions: sender },
    profiled: {
      mode: "primary",
      permissions: allow,
      model_profiles: [
        { alias: "one", model: "test/parent" },
        { alias: "two", model: "test/other" },
      ],
    },
  },
})

/** Waits for the sender's pending permission request, as a user would see it. */
const asked = (scoped: Party["scoped"]) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 400; attempt++) {
      const pending = yield* Permission.Service.use((permission) => permission.list()).pipe(Effect.provide(scoped))
      if (pending.length > 0) return pending[0]
      yield* Effect.sleep("5 millis")
    }
    return yield* Effect.die(new Error("no permission request was raised"))
  })

/** A deny on a listed profile's `#alias`: the native assertion's refusal, unchanged by the unlisted-model cause. */
const LISTED_DENIED = "Permission denied: interlink"

/** A plain native denial of a contact whose model (`third`) none of the agent's profiles names. */
const MODEL_DENIED = (sessionID: string) =>
  `Permission denied: you may not contact ${sessionID}: your \`interlink\` rules don't allow its model \`third\`.`

/** The recheck's refusal when the target was or is named by its model ID. */
const CONTACT_CHANGED = "The target's agent, model or profile changed while waiting for your answer; send again."

const rule = (resource: string, effect: "allow" | "ask" | "deny") => ({ action: "interlink", resource, effect })

/** One listed profile (`one`); `third` is unlisted unless `listed`. A legacy `old` points at the agent. */
const snapshotting = (sender: unknown[] = allow, listed = false) => ({
  default_agent: "profiled",
  agents: {
    ...configuration.agents,
    principal: { ...configuration.agents.principal, permissions: sender },
    profiled: {
      mode: "primary",
      permissions: allow,
      model_profiles: [
        { alias: "one", model: "test/parent" },
        ...(listed ? [{ alias: "three", model: "test/third" }] : []),
      ],
    },
    old: { superseded_by: "profiled#one" },
  },
})

/** The typed denials an Interlink send raised, and what their own rules give each resource. */
const denials = (scoped: Party["scoped"]) =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service.pipe(Effect.provide(scoped))
    const seen: Permission.BlockedError[] = []
    yield* hooks.register("tool", "execute.after", (event) =>
      Effect.sync(() => {
        if (
          event.tool === "interlink" &&
          event.status === "error" &&
          event.error.error instanceof Permission.BlockedError
        )
          seen.push(event.error.error)
      }),
    )
    return seen
  })
const effects = (denial: Permission.BlockedError) =>
  denial.resources.map((resource) => Permission.evaluate(denial.permission, resource, denial.rules).effect)

/** `profiled`, but with two aliases naming one model: that model's membership is ambiguous. */
const twinned = (sender: unknown[]) => {
  const base = profiled(sender)
  return {
    agents: {
      ...base.agents,
      profiled: {
        ...base.agents.profiled,
        model_profiles: [
          ...base.agents.profiled.model_profiles,
          ...["x", "y"].map((alias) => ({ alias, model: "test/third" })),
        ],
      },
    },
  }
}

const reply = (scoped: Party["scoped"], requestID: Permission.ID, decision: Permission.Reply) =>
  Permission.Service.use((permission) => permission.reply({ requestID, reply: decision })).pipe(Effect.provide(scoped))

describe("native Interlink, permissions and targets", () => {
  enabled.live(
    "a profiled target adds <agent>#<alias>, a deny on it refuses; an unlisted model adds <agent>#<model ID> and is reachable under an allow on <agent>#* (proof 17)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(
            dir,
            profiled([
              ...allow,
              { action: "interlink", resource: "profiled#*", effect: "allow" },
              { action: "interlink", resource: "profiled#two", effect: "deny" },
            ]),
          )
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const one = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/parent"),
          })
          const two = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/other#fast"),
          })
          const off = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/third#fast"),
          })
          expect((yield* call(a, "interlink", { kind: "task", sessionID: one.id, prompt: "x" })).status).toBe(
            "completed",
          )
          // A variant change keeps the alias, so the deny on #two still matches; its refusal is the unchanged one.
          const denied = yield* call(a, "interlink", { kind: "task", sessionID: two.id, prompt: "x" })
          expect(denied.status).toBe("error")
          expect(text(denied)).toBe(LISTED_DENIED)
          // The unlisted model is contacted as a profile named by its model ID would be.
          const unlisted = yield* call(a, "interlink", { kind: "task", sessionID: off.id, prompt: "x" })
          expect(unlisted.status).toBe("completed")
          expect(yield* sessions.inbox(off.id)).toHaveLength(1)
        }),
      ),
  )

  for (const rule of ["profiled#third", "profiled#*hir*"])
    enabled.live(
      `a deny on ${rule} refuses the unlisted target and names its model; the listed target stays reachable (proof 17)`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(
              dir,
              profiled([...allow, { action: "interlink", resource: rule, effect: "deny" }]),
            )
            const a = yield* party(where, "principal")
            const sessions = yield* Session.Service
            const one = yield* sessions.create({
              location: where,
              agent: Agent.ID.make("profiled"),
              model: ref("test/parent"),
            })
            // The model's provider and effort are not part of its resource.
            const off = yield* sessions.create({
              location: where,
              agent: Agent.ID.make("profiled"),
              model: ref("test/third#fast"),
            })
            const refused = yield* call(a, "interlink", { kind: "task", sessionID: off.id, prompt: "x" })
            expect(refused.status).toBe("error")
            expect(text(refused)).toBe(MODEL_DENIED(off.id))
            expect(yield* sessions.inbox(off.id)).toHaveLength(0)
            expect((yield* call(a, "interlink", { kind: "task", sessionID: one.id, prompt: "x" })).status).toBe(
              "completed",
            )
          }),
        ),
    )

  enabled.live(
    "a model two profiles name stays closed, even under an allow on <agent>#*; an unlisted model beside it is reached",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(
            dir,
            twinned([...allow, { action: "interlink", resource: "profiled#*", effect: "allow" }]),
          )
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const doubled = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/third"),
          })
          const free = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/fourth"),
          })
          const refused = yield* call(a, "interlink", { kind: "task", sessionID: doubled.id, prompt: "x" })
          expect(refused.status).toBe("error")
          expect(text(refused)).toBe(
            `${doubled.id}'s model \`third\` is named by more than one profile of its agent, so contact rules that name a profile can't be checked; remove the duplicate from that agent's model_profiles, or select a model with one profile.`,
          )
          expect(yield* sessions.inbox(doubled.id)).toHaveLength(0)
          const listed = text(yield* call(a, "session_status", { mode: "active" }))
          expect(listed).toContain(`${doubled.id}`)
          expect(listed).toContain(" · profile not verified (ambiguous)")
          expect((yield* call(a, "interlink", { kind: "task", sessionID: free.id, prompt: "x" })).status).toBe(
            "completed",
          )
        }),
      ),
  )

  enabled.live(
    "a second alias for a model does not lift a deny on its first alias; a genuinely unlisted model is still reached",
    () =>
      withDir((home) =>
        withDir((other) =>
          Effect.gen(function* () {
            const restricted = { alias: "gpt-restricted", model: "test/same-model" }
            const rules = [...allow, { action: "interlink", resource: "profiled#*gpt*", effect: "deny" }]
            const once = profiled(rules)
            const one = [...once.agents.profiled.model_profiles, restricted]
            const two = [...one, { alias: "second-name", model: "test/same-model" }]
            const at = (model_profiles: typeof two) => ({
              agents: { ...once.agents, profiled: { ...once.agents.profiled, model_profiles } },
            })
            const here = yield* location(home, at(one))
            const there = yield* location(other, at(two))
            const a = yield* party(here, "principal")
            const sessions = yield* Session.Service
            const create = (where: typeof here, model: string) =>
              sessions.create({ location: where, agent: Agent.ID.make("profiled"), model: ref(model) })
            const unique = yield* create(here, "test/same-model")
            const doubled = yield* create(there, "test/same-model")
            const unlisted = yield* create(there, "test/new-model")
            const listed = text(yield* call(a, "session_status", { mode: "active" }))
            const send = (session: { readonly id: string }) =>
              call(a, "interlink", { kind: "task", sessionID: session.id, prompt: "x" })
            expect((yield* send(unique)).status).toBe("error")
            expect((yield* send(doubled)).status).toBe("error")
            expect((yield* send(unlisted)).status).toBe("completed")
            expect(yield* sessions.inbox(doubled.id)).toHaveLength(0)
            expect(listed).not.toContain(unique.id)
            expect(listed).toContain(unlisted.id)
          }),
        ),
      ),
  )

  enabled.live(
    "a policy that wants the bare agent in every qualified check sees the whole contact: the unlisted send succeeds as status shows (M1)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, profiled(allow))
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const target = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/third"),
          })
          const hooks = yield* PluginHooks.Service.pipe(Effect.provide(a.scoped))
          const seen: string[][] = []
          yield* hooks.register("permission", "evaluate", (event) =>
            Effect.sync(() => {
              if (event.action !== "interlink") return
              seen.push([...event.resources])
              if (event.resources.length === 1 && event.resources[0]!.startsWith("profiled#")) {
                event.effect = "deny"
                event.message = "Qualified checks must include the bare agent."
              }
            }),
          )
          const listed = text(yield* call(a, "session_status", { mode: "active" }))
          const sent = yield* call(a, "interlink", { kind: "task", sessionID: target.id, prompt: "x" })
          expect(listed).toContain(target.id)
          expect(sent.status).toBe("completed")
          expect(yield* sessions.inbox(target.id)).toHaveLength(1)
          // No check of the qualifier alone was made.
          expect(seen.some((resources) => resources.length === 1 && resources[0]!.startsWith("profiled#"))).toBe(false)
          expect(seen).toContainEqual(["profiled", "profiled#third"])
        }),
      ),
  )

  enabled.live("a policy's own reason for denying an unlisted contact is kept as it is (M1)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, profiled(allow))
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const denied = yield* sessions.create({
          location: where,
          agent: Agent.ID.make("profiled"),
          model: ref("test/third"),
        })
        const reason = "This team's policy requires you to contact its intake session."
        const hooks = yield* PluginHooks.Service.pipe(Effect.provide(a.scoped))
        yield* hooks.register("permission", "evaluate", (event) =>
          Effect.sync(() => {
            if (event.action === "interlink" && event.resources.includes("profiled#third")) {
              event.effect = "deny"
              event.message = reason
            }
          }),
        )
        const refused = yield* call(a, "interlink", { kind: "task", sessionID: denied.id, prompt: "x" })
        expect(refused.status).toBe("error")
        expect(text(refused)).toBe(reason)
      }),
    ),
  )

  enabled.live(
    "a model no rule names falls to the default deny: refused with its cause, and nothing is asked (M1)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, profiled([{ action: "interlink", resource: "profiled", effect: "allow" }]))
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const target = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/third"),
          })
          const refused = yield* call(a, "interlink", { kind: "task", sessionID: target.id, prompt: "x" })
          expect(text(refused)).toBe(MODEL_DENIED(target.id))
          const pending = yield* Permission.Service.use((permission) => permission.list()).pipe(
            Effect.provide(a.scoped),
          )
          expect(pending).toHaveLength(0)
          expect(yield* sessions.inbox(target.id)).toHaveLength(0)
        }),
      ),
  )

  enabled.live(
    "after an ask, an unlisted target is admitted unchanged; a move to a listed profile or to another unlisted model is refused as changed (§2.11)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, profiled([{ action: "interlink", resource: "*", effect: "ask" }]))
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const target = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/third#fast"),
          })
          // A target named by its model ID may have changed its agent, model or profile membership.
          const changed = CONTACT_CHANGED

          const steady = yield* call(a, "interlink", { sessionID: target.id, prompt: "steady" }).pipe(Effect.forkChild)
          const first = yield* asked(a.scoped)
          // The ask names the model by its ID alone, as it saves the resources.
          expect(first.save).toEqual(["profiled", "profiled#third"])
          yield* reply(a.scoped, first.id, "once")
          expect((yield* Fiber.join(steady)).status).toBe("completed")

          for (const move of ["test/parent", "test/fourth"]) {
            yield* sessions.switchModel({ sessionID: target.id, model: ref("test/third") })
            const moving = yield* call(a, "interlink", { sessionID: target.id, prompt: move }).pipe(Effect.forkChild)
            const second = yield* asked(a.scoped)
            yield* sessions.switchModel({ sessionID: target.id, model: ref(move) })
            yield* reply(a.scoped, second.id, "once")
            expect(text(yield* Fiber.join(moving))).toBe(changed)
          }
          expect(yield* sessions.inbox(target.id)).toHaveLength(1)
        }),
      ),
  )

  for (const denied of [false, true])
    enabled.live(
      `session_status judges an unlisted target as a send would, and shows its model (${denied ? "denied" : "allowed"}; §2.7)`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(
              dir,
              profiled(
                denied ? [...allow, { action: "interlink", resource: "profiled#third", effect: "deny" }] : allow,
              ),
            )
            const a = yield* party(where, "principal")
            const sessions = yield* Session.Service
            const target = yield* sessions.create({
              location: where,
              agent: Agent.ID.make("profiled"),
              model: ref("test/third"),
            })
            const listed = text(yield* call(a, "session_status", { mode: "active" }))
            const sent = yield* call(a, "interlink", { kind: "task", sessionID: target.id, prompt: "x" })
            if (denied) {
              expect(listed).not.toContain(target.id)
              return expect(sent.status).toBe("error")
            }
            expect(listed).toContain(target.id)
            expect(listed).toContain(" · model third, not a listed profile")
            expect(sent.status).toBe("completed")
          }),
        ),
    )

  enabled.live(
    "after an ask, a changed target is refused without a second ask; an unchanged one is admitted (§2.11)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, profiled([{ action: "interlink", resource: "*", effect: "ask" }]))
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const target = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/parent"),
          })

          const steady = yield* call(a, "interlink", { sessionID: target.id, prompt: "steady" }).pipe(Effect.forkChild)
          const first = yield* asked(a.scoped)
          yield* reply(a.scoped, first.id, "once")
          expect((yield* Fiber.join(steady)).status).toBe("completed")

          const moving = yield* call(a, "interlink", { sessionID: target.id, prompt: "moving" }).pipe(Effect.forkChild)
          const second = yield* asked(a.scoped)
          // The target's selection moves to another profile while the ask waits.
          yield* sessions.switchModel({ sessionID: target.id, model: ref("test/other") })
          yield* reply(a.scoped, second.id, "once")
          const result = yield* Fiber.join(moving)
          expect(text(result)).toBe("The target's agent or profile changed while waiting for your answer; send again.")
          const pending = yield* Permission.Service.use((permission) => permission.list()).pipe(
            Effect.provide(a.scoped),
          )
          expect(pending).toHaveLength(0)
          expect(yield* sessions.inbox(target.id)).toHaveLength(1)
        }),
      ),
  )

  enabled.live(
    "the contact ask saves its resources: Always allow covers that agent and alias, not another alias (2.11)",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, profiled([{ action: "interlink", resource: "*", effect: "ask" }]))
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const one = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/parent"),
          })
          const two = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("profiled"),
            model: ref("test/other"),
          })

          const first = yield* call(a, "interlink", { sessionID: one.id, prompt: "first" }).pipe(Effect.forkChild)
          const ask = yield* asked(a.scoped)
          expect(ask.action).toBe("interlink")
          expect(ask.save).toEqual(["profiled", "profiled#one"])
          yield* reply(a.scoped, ask.id, "always")
          expect((yield* Fiber.join(first)).status).toBe("completed")

          // The saved approval answers the next send to the same agent and alias without asking.
          const again = yield* call(a, "interlink", { sessionID: one.id, prompt: "again" }).pipe(
            Effect.timeoutOption("10 seconds"),
          )
          expect(again._tag).toBe("Some")
          expect(yield* sessions.inbox(one.id)).toHaveLength(2)

          // Another alias of the same agent is not covered, so it asks.
          const other = yield* call(a, "interlink", { sessionID: two.id, prompt: "other" }).pipe(Effect.forkChild)
          const next = yield* asked(a.scoped)
          expect(next.save).toEqual(["profiled", "profiled#two"])
          yield* reply(a.scoped, next.id, "once")
          expect((yield* Fiber.join(other)).status).toBe("completed")
        }),
      ),
  )

  enabled.live(
    "a cold target is listed on its bare agent and stays cold; a send loads it and succeeds (proofs 16, 17)",
    () =>
      withDir((home) =>
        withDir((cold) =>
          Effect.gen(function* () {
            const a = yield* party(yield* location(home), "principal")
            const coldWhere = yield* location(cold)
            const sessions = yield* Session.Service
            const target = yield* sessions.create({
              location: coldWhere,
              agent: Agent.ID.make("principal"),
              model: ref("test/parent"),
            })
            // The map itself, not the service's own probe, is the instrument here.
            const locations = yield* LocationServiceMap.Service
            const built = RcMap.has(locations.rcMap, LocationServiceMap.canonical(coldWhere))
            expect(yield* built).toBe(false)
            const listed = text(yield* call(a, "session_status", { mode: "active" }))
            expect(listed).toContain(`${target.id} · idle`)
            expect(listed).toContain("profile not verified (project not loaded)")
            expect(yield* built).toBe(false)
            const sent = yield* call(a, "interlink", { kind: "task", sessionID: target.id, prompt: "wake up" })
            expect(sent.status).toBe("completed")
            expect(yield* built).toBe(true)
            expect(yield* sessions.inbox(target.id)).toHaveLength(1)
          }),
        ),
      ),
  )

  enabled.live("a bare-agent deny refuses before any Location loads (proof 16/17 control)", () =>
    withDir((home) =>
      withDir((cold) =>
        Effect.gen(function* () {
          const a = yield* party(
            yield* location(home, {
              agents: {
                ...configuration.agents,
                principal: {
                  ...configuration.agents.principal,
                  permissions: [...allow, { action: "interlink", resource: "worker", effect: "deny" }],
                },
              },
            }),
            "principal",
          )
          const sessions = yield* Session.Service
          const target = yield* sessions.create({
            location: yield* location(cold),
            agent: Agent.ID.make("worker"),
            model: ref("test/parent"),
          })
          const refused = yield* call(a, "interlink", { sessionID: target.id, prompt: "no" })
          expect(text(refused)).toContain("Permission denied")
          const locations = yield* LocationServiceMap.Service
          expect(yield* RcMap.has(locations.rcMap, LocationServiceMap.canonical(target.location))).toBe(false)
        }),
      ),
    ),
  )

  enabled.live("a send to a target whose plugins are still activating waits, then reads and decides (audit N-1)", () =>
    withDir((home) =>
      withDir((cold) =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>()
          const entered = yield* Deferred.make<void>()
          const sdk = yield* SdkPlugins.Service
          yield* sdk.register({
            id: "test.interlink.slow-activation",
            effect: (host) =>
              host.location.directory.includes(cold.split(/[\\/]/).at(-1)!)
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(held)))
                : Effect.void,
          })
          const a = yield* party(yield* location(home), "principal")
          const sessions = yield* Session.Service
          const target = yield* sessions.create({
            location: yield* location(cold),
            agent: Agent.ID.make("principal"),
            model: ref("test/parent"),
          })
          const sending = yield* call(a, "interlink", {
            kind: "task",
            sessionID: target.id,
            prompt: "after activation",
          }).pipe(Effect.forkChild)
          yield* Deferred.await(entered)
          yield* Effect.sleep("50 millis")
          // While activation is pending the send neither refuses nor admits.
          expect(sending.pollUnsafe()).toBeUndefined()
          expect(yield* sessions.inbox(target.id)).toHaveLength(0)
          yield* Deferred.succeed(held, undefined)
          const result = yield* Fiber.join(sending)
          expect(result.status).toBe("completed")
          expect(yield* sessions.inbox(target.id)).toHaveLength(1)
        }),
      ),
    ),
  )

  enabled.live("status visibility: an ask rule shows a target without asking; a deny hides it (GPT M-05)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, {
          agents: {
            ...configuration.agents,
            principal: {
              ...configuration.agents.principal,
              permissions: [
                { action: "interlink", resource: "*", effect: "allow" },
                { action: "interlink", resource: "worker", effect: "ask" },
                { action: "interlink", resource: "plain", effect: "deny" },
              ],
            },
          },
        })
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const asking = yield* sessions.create({
          location: where,
          agent: Agent.ID.make("worker"),
          model: ref("test/parent"),
        })
        const denied = yield* sessions.create({
          location: where,
          agent: Agent.ID.make("plain"),
          model: ref("test/parent"),
        })
        const bus = yield* Bus.Service
        const raised: string[] = []
        yield* bus.listen((event) =>
          Effect.sync(() => {
            if (event.type === Permission.Event.Asked.type) raised.push(event.type)
          }),
        )
        const listed = text(yield* call(a, "session_status", { mode: "active" }))
        expect(listed).toContain(asking.id)
        expect(listed).not.toContain(denied.id)
        expect(raised).toEqual([])
      }),
    ),
  )
})

describe("native Interlink, the cause of a denied unlisted contact is read from the denial's own rules", () => {
  enabled.live("a reasonless task policy on the bare agent keeps the native denial; a message still goes", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, snapshotting())
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const target = yield* sessions.create({
          location: where,
          agent: Agent.ID.make("profiled"),
          model: ref("test/third"),
        })
        const seen = yield* denials(a.scoped)
        const hooks = yield* PluginHooks.Service.pipe(Effect.provide(a.scoped))
        yield* hooks.register("permission", "evaluate", (event) =>
          Effect.sync(() => {
            if (event.action === "interlink" && event.metadata?.kind === "task" && event.resources.includes("profiled"))
              event.effect = "deny"
          }),
        )
        const task = yield* call(a, "interlink", { kind: "task", sessionID: target.id, prompt: "x" })
        expect(task.status).toBe("error")
        expect(text(task)).toBe(LISTED_DENIED)
        expect(seen).toHaveLength(1)
        expect(effects(seen[0]!)).toEqual(["allow", "allow"])
        expect(yield* sessions.inbox(target.id)).toHaveLength(0)
        expect((yield* call(a, "interlink", { kind: "message", sessionID: target.id, prompt: "x" })).status).toBe(
          "completed",
        )
        expect(yield* pendingAsks(a.scoped)).toHaveLength(0)
      }),
    ),
  )

  enabled.live("a bare-agent deny added while the target's project loads keeps the native denial", () =>
    withDir((home) =>
      withDir((cold) =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>()
          const entered = yield* Deferred.make<void>()
          const sdk = yield* SdkPlugins.Service
          yield* sdk.register({
            id: "test.unlisted-cause.held-activation",
            effect: (host) =>
              host.location.directory.includes(path.basename(cold))
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(held)))
                : Effect.void,
          })
          const a = yield* party(yield* location(home, snapshotting()), "principal")
          const there = yield* location(cold, snapshotting())
          const seen = yield* denials(a.scoped)
          const sessions = yield* Session.Service
          const target = yield* sessions.create({
            location: there,
            agent: Agent.ID.make("profiled"),
            model: ref("test/third"),
          })
          const sending = yield* call(a, "interlink", { sessionID: target.id, prompt: "x" }).pipe(Effect.forkChild)
          // The stored bare-agent check has passed before the target's Location activates.
          yield* Deferred.await(entered)
          yield* sessions.setPermissions({ sessionID: a.session.id, permissions: [rule("profiled", "deny")] })
          yield* Deferred.succeed(held, undefined)
          const denied = yield* Fiber.join(sending)
          expect(denied.status).toBe("error")
          expect(text(denied)).toBe(LISTED_DENIED)
          expect(seen).toHaveLength(1)
          expect(effects(seen[0]!)).toEqual(["deny", "allow"])
          expect(yield* sessions.inbox(target.id)).toHaveLength(0)
          expect(yield* pendingAsks(a.scoped)).toHaveLength(0)
        }),
      ),
    ),
  )

  enabled.live(
    "a project-default or legacy-pointer target names its model only when its canonical bare agent is not what refused",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, snapshotting([...allow, rule("profiled", "deny")]))
          const a = yield* party(where, "principal")
          const sessions = yield* Session.Service
          const defaulted = yield* sessions.create({ location: where, model: ref("test/third") })
          const legacy = yield* sessions.create({
            location: where,
            agent: Agent.ID.make("old"),
            model: ref("test/third"),
          })
          for (const target of [defaulted, legacy])
            expect(text(yield* call(a, "interlink", { sessionID: target.id, prompt: "x" }))).toBe(LISTED_DENIED)
          // With both resources denied, the bare agent is part of what refused: the model is not named. (The
          // project-default target has no stored agent, so no earlier check stops it before the assertion.)
          yield* sessions.setPermissions({ sessionID: a.session.id, permissions: [rule("*", "deny")] })
          expect(text(yield* call(a, "interlink", { sessionID: defaulted.id, prompt: "x" }))).toBe(LISTED_DENIED)
          // With the bare agent allowed and the model refused, the model is named for both.
          yield* sessions.setPermissions({
            sessionID: a.session.id,
            permissions: [rule("profiled", "allow"), rule("profiled#third", "deny")],
          })
          for (const target of [defaulted, legacy])
            expect(text(yield* call(a, "interlink", { sessionID: target.id, prompt: "x" }))).toBe(
              MODEL_DENIED(target.id),
            )
        }),
      ),
  )

  enabled.live("a reload that only lists the model during the ask is refused as a changed contact", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const rules = [rule("*", "ask")]
        const where = yield* location(dir, snapshotting(rules))
        const a = yield* party(where, "principal")
        const sessions = yield* Session.Service
        const target = yield* sessions.create({
          location: where,
          agent: Agent.ID.make("profiled"),
          model: ref("test/third"),
        })
        const service = yield* AcfInterlink.Service
        const candidate = yield* call(a, "interlink", { sessionID: target.id, prompt: "x" }).pipe(Effect.forkChild)
        const request = yield* asked(a.scoped)
        expect(request.resources).toEqual(["profiled", "profiled#third"])
        yield* location(dir, snapshotting(rules, true))
        yield* reload(a.scoped)
        yield* eventually(service.identify(target).pipe(Effect.map((read) => read.identity.profile.state === "known")))
        yield* reply(a.scoped, request.id, "once")
        const denied = yield* Fiber.join(candidate)
        expect(text(denied)).toBe(CONTACT_CHANGED)
        expect(yield* sessions.inbox(target.id)).toHaveLength(0)
        expect(yield* pendingAsks(a.scoped)).toHaveLength(0)
      }),
    ),
  )
})

describe("InterlinkIdentity.contact: the resources a contact asserts (CP-ocp-103 P-2)", () => {
  const model = ref("test/third#fast")
  test("a listed profile and no profile keep their sets; a model outside the listed profiles is named by its ID", () => {
    expect(InterlinkIdentity.contact("profiled", { profile: { state: "known", alias: "one" } })).toEqual([
      "profiled",
      "profiled#one",
    ])
    expect(InterlinkIdentity.contact("profiled", { profile: { state: "none" }, selectedModel: model })).toEqual([
      "profiled",
    ])
    expect(
      InterlinkIdentity.contact("profiled", {
        profile: { state: "unknown", reason: "unlisted" },
        selectedModel: model,
      }),
    ).toEqual(["profiled", "profiled#third"])
  })

  test("a profile that cannot be judged fails closed: a model two profiles name, and an unlisted one without a model", () => {
    for (const reason of ["catalog-unavailable", "selection-unavailable", "ambiguous"] as const)
      expect(
        InterlinkIdentity.contact("profiled", { profile: { state: "unknown", reason }, selectedModel: model }),
      ).toBeUndefined()
    expect(InterlinkIdentity.contact("profiled", { profile: { state: "unknown", reason: "unlisted" } })).toBeUndefined()
  })

  test("refusals for a profile that cannot be judged say what to do; a catalog that has not loaded keeps its text", () => {
    expect(InterlinkText.refusal.profileUnknown("ses_x", "selection-unavailable")).toBe(
      "ses_x has no model selected, so contact rules that name a model can't be checked; try again once a model is selected in that session.",
    )
    expect(InterlinkText.refusal.profileUnknown("ses_x", "ambiguous", "third")).toBe(
      "ses_x's model `third` is named by more than one profile of its agent, so contact rules that name a profile can't be checked; remove the duplicate from that agent's model_profiles, or select a model with one profile.",
    )
    expect(InterlinkText.refusal.profileUnknown("ses_x", "ambiguous")).toBe(
      "ses_x's model is named by more than one profile of its agent, so contact rules that name a profile can't be checked; remove the duplicate from that agent's model_profiles, or select a model with one profile.",
    )
    expect(InterlinkText.refusal.profileUnknown("ses_x", "catalog-unavailable")).toBe(
      "The model profile of ses_x cannot be verified: its project's plugins or configuration have not loaded completely (catalog-unavailable). Try again shortly, or check that project's configuration.",
    )
  })
})
