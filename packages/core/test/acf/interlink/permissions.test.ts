// CP-ocp-103 §2.3 send step 1, §2.11 and proofs 16/17: profile resources, fail-closed unknown profiles, the recheck
// after an ask, cold targets (sent to after a load; listed without one) and a target whose activation is held.
import { beforeEach, describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, RcMap } from "effect"
import { InterlinkIdentity } from "@opencode/core/acf/interlink/identity"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import {
  allow,
  call,
  configuration,
  enabled,
  execution,
  location,
  party,
  ref,
  text,
  withDir,
  type Party,
} from "./harness"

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
            expect(text(refused)).toBe(
              `Permission denied: you may not contact ${off.id}: its model \`third\` is denied by an \`interlink\` rule.`,
            )
            expect(yield* sessions.inbox(off.id)).toHaveLength(0)
            expect((yield* call(a, "interlink", { kind: "task", sessionID: one.id, prompt: "x" })).status).toBe(
              "completed",
            )
          }),
        ),
    )

  for (const denied of [false, true])
    enabled.live(
      `an ambiguous model, named by two aliases, is contacted by its model ID as an unlisted one is (${denied ? "denied" : "allowed"})`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(
              dir,
              twinned(denied ? [...allow, { action: "interlink", resource: "profiled#third", effect: "deny" }] : allow),
            )
            const a = yield* party(where, "principal")
            const sessions = yield* Session.Service
            const target = yield* sessions.create({
              location: where,
              agent: Agent.ID.make("profiled"),
              model: ref("test/third"),
            })
            const sent = yield* call(a, "interlink", { kind: "task", sessionID: target.id, prompt: "x" })
            if (!denied) return expect(sent.status).toBe("completed")
            expect(text(sent)).toBe(
              `Permission denied: you may not contact ${target.id}: its model \`third\` is denied by an \`interlink\` rule.`,
            )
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
          const changed = "The target's agent or profile changed while waiting for your answer; send again."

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
    for (const reason of ["unlisted", "ambiguous"] as const)
      expect(
        InterlinkIdentity.contact("profiled", { profile: { state: "unknown", reason }, selectedModel: model }),
      ).toEqual(["profiled", "profiled#third"])
  })

  test("a profile that cannot be judged fails closed, the unlisted one without a model included", () => {
    for (const reason of ["catalog-unavailable", "selection-unavailable"] as const)
      expect(
        InterlinkIdentity.contact("profiled", { profile: { state: "unknown", reason }, selectedModel: model }),
      ).toBeUndefined()
    for (const reason of ["unlisted", "ambiguous"] as const)
      expect(InterlinkIdentity.contact("profiled", { profile: { state: "unknown", reason } })).toBeUndefined()
  })

  test("a target whose model is not yet known is refused in plain words; a catalog that has not loaded keeps its text", () => {
    expect(InterlinkText.refusal.profileUnknown("ses_x", "selection-unavailable")).toBe(
      "ses_x's model isn't known yet, so contact rules that name a model can't be checked; try again after it has run.",
    )
    expect(InterlinkText.refusal.profileUnknown("ses_x", "catalog-unavailable")).toBe(
      "The model profile of ses_x cannot be verified: its project's plugins or configuration have not loaded completely (catalog-unavailable). Try again shortly, or check that project's configuration.",
    )
  })
})
