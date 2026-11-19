// CP-ocp-103 §3 slice P: Interlink consumes CP-ocp-102's identity library (P-1 forCall, P-2 read, P-3 catalog). These
// prove what the consumer owns: the sender snapshot is the issuing header, unverified generations refuse, and a
// profiled new session starts on the preflighted profile model.
import { beforeEach, describe, expect } from "bun:test"
import { Effect, RcMap } from "effect"
import { AcfOrigin } from "@opencode/schema/acf-origin"
import { Agent } from "@opencode/core/agent"
import { Agent as AgentSchema } from "@opencode/schema/agent"
import { Bus } from "@opencode/core/bus"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { InterlinkWindow } from "@opencode/core/acf/interlink/window"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin/service"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import {
  allow,
  call,
  configuration,
  enabled,
  execution,
  location,
  metadata,
  party,
  ref,
  text,
  withDir,
} from "./harness"

const Table = InterlinkSql.InterlinkTable

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const rows = Effect.fn("InterlinkProfilesTest.rows")(function* () {
  const { db } = yield* Database.Service
  return yield* db.select().from(Table).all().pipe(Effect.orDie)
})

/** Principals that may start sessions in other project directories, plus a profiled target agent. */
const starting = {
  ...configuration,
  providers: {
    test: { models: { parent: {}, other: { variants: [{ id: "fast" }] }, third: { variants: [{ id: "fast" }] } } },
  },
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [...allow, { action: "external_directory", resource: "*", effect: "allow" }],
    },
    profiled: {
      mode: "primary",
      permissions: allow,
      model_profiles: [
        { alias: "one", model: "test/parent" },
        { alias: "two", model: "test/other#fast" },
        { alias: "gone", model: "test/missing" },
        // Served model, unserved variant: only the P-3 preflight can tell.
        { alias: "odd", model: "test/third#turbo" },
      ],
    },
  },
}

/** An instrument independent of the service under test: is the Location built or booting in the shared map? */
const built = (where: Location.Ref) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    return yield* RcMap.has(locations.rcMap, LocationServiceMap.canonical(where))
  })

const complete = (scoped: Effect.Success<ReturnType<typeof party>>["scoped"]) =>
  Plugin.Service.use((plugins) => Effect.succeed(plugins.contextInventory?.().complete)).pipe(Effect.provide(scoped))

describe("native Interlink, CP-ocp-102 identity consumption (slice P)", () => {
  ;(enabled.live(
    "a fresh legacy target uses its declared non-first profile and agentOf resolves only warm target scope",
    () =>
      withDir((home) =>
        withDir((other) =>
          Effect.gen(function* () {
            const config = {
              ...starting,
              experimental: { acf_role_profiles: true },
              agents: { ...starting.agents, old: { superseded_by: "profiled#two" } },
            }
            const a = yield* party(yield* location(home, config), "principal")
            const where = yield* location(other, config)
            const sessions = yield* Session.Service
            const link = yield* AcfInterlink.Service
            const idle = yield* sessions.create({ location: where, agent: Agent.ID.make("old") })
            expect(yield* link.agentOf(idle)).toBe(Agent.ID.make("old"))
            expect(yield* built(where)).toBe(false)
            yield* party(where, "principal")
            expect(yield* link.agentOf(idle)).toBe(Agent.ID.make("profiled"))
            const result = yield* call(a, "interlink", {
              kind: "task",
              target_project: other,
              agent: "old",
              prompt: "non-first pointer default",
            })
            expect(result.status).toBe("completed")
            const created = yield* sessions.get(Session.ID.make(metadata(result).recipient))
            expect(created.agent).toBe(Agent.ID.make("profiled"))
            expect(created.model).toEqual(ref("test/other#fast"))
            expect((yield* sessions.get(idle.id)).agent).toBe(Agent.ID.make("old"))
          }),
        ),
      ),
  ),
    enabled.live(
      "the sender snapshot is the streamed issuing header; an unstreamed one refuses and writes nothing",
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(dir, starting)
            const a = yield* party(where, "principal")
            const b = yield* party(where, "principal")
            const sessions = yield* Session.Service
            // A later selection change must not reach the frozen snapshot.
            const sent = yield* call(a, "interlink", { kind: "message", sessionID: b.session.id, prompt: "hello" })
            expect(sent.status).toBe("completed")
            yield* sessions.switchModel({ sessionID: a.session.id, model: ref("test/other") })

            const [row] = (yield* rows()).filter((item) => item.id === metadata(sent).id)
            expect(row.sender_identity).toMatchObject({
              sessionID: a.session.id,
              agentID: "principal",
              profile: { state: "unknown", reason: "selection-unavailable" },
              served: { state: "known", model: ref("test/parent"), assistantMessageID: row.sender_message },
              scope: "attempt",
            })
            expect(row.sender_identity?.selectedModel).toBeUndefined()
            // The admitted input's origin carries the same snapshot, by value.
            expect(row.payload).toBeTruthy()
            expect(AcfOrigin.read(row.payload?.metadata)?.sender?.identity).toEqual(row.sender_identity ?? undefined)
            // Negative control: an issuing response that never streamed is not accepted evidence (CP-102 P-1).
            const bus = yield* Bus.Service
            const unstreamed = SessionMessage.ID.create()
            yield* bus.publish(SessionEvent.Step.Started, {
              sessionID: a.session.id,
              assistantMessageID: unstreamed,
              agent: Agent.ID.make("principal"),
              model: ref("test/parent"),
              started: 0,
            })
            const before = (yield* rows()).length
            const refused = yield* call(
              a,
              "interlink",
              { kind: "message", sessionID: b.session.id, prompt: "again" },
              { messageID: unstreamed },
            )
            expect(refused.status).toBe("error")
            expect(text(refused)).toContain("cannot be identified")
            expect((yield* rows()).length).toBe(before)
          }),
        ),
    ))

  enabled.live("an unverified target generation refuses as catalog-unavailable; a verified one admits", () =>
    withDir((home) =>
      withDir((broken) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(home, starting), "principal")
          const good = yield* party(yield* location(home, starting), "principal")
          // A plugin entry the normalizer drops: activation settles, but its inventory is not loss-free.
          const bad = yield* party(yield* location(broken, { ...starting, plugins: [42] }), "principal")
          // Calibrate the instrument: the native signal is complete at home and incomplete in the broken project.
          expect(yield* complete(good.scoped)).toBe(true)
          expect(yield* complete(bad.scoped)).toBe(false)
          const ok = yield* call(a, "interlink", { kind: "message", sessionID: good.session.id, prompt: "x" })
          expect(ok.status).toBe("completed")
          const refused = yield* call(a, "interlink", { kind: "message", sessionID: bad.session.id, prompt: "x" })
          expect(refused.status).toBe("error")
          expect(text(refused)).toContain("cannot be verified")
          const start = yield* call(a, "interlink", {
            kind: "task",
            target_project: broken,
            agent: "principal",
            prompt: "x",
          })
          expect(start.status).toBe("error")
          expect(text(start)).toContain("cannot be verified")
          expect((yield* rows()).filter((item) => item.recipient_session === bad.session.id)).toEqual([])
          // Discovery shows the same fact rather than hiding the session.
          const listed = text(yield* call(a, "session_status", { mode: "active" }))
          expect(listed).toContain(`${bad.session.id} · idle`)
          expect(listed.split("\n").find((line) => line.includes(bad.session.id))).toContain(
            "profile not verified (project loaded, but its plugins or configuration did not load completely)",
          )
          expect(listed.split("\n").find((line) => line.includes(good.session.id))).not.toContain("not verified")
          expect((yield* rows()).filter((item) => item.created)).toEqual([])
        }),
      ),
    ),
  )

  enabled.live("a profiled new session starts on the preflighted profile model; an unserved profile refuses", () =>
    withDir((home) =>
      withDir((other) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(home, starting), "principal")
          yield* party(yield* location(other, starting), "principal")
          const sessions = yield* Session.Service
          const started = yield* call(a, "interlink", {
            kind: "task",
            target_project: other,
            agent: "profiled",
            model_profile: "two",
            prompt: "work",
          })
          expect(started.status).toBe("completed")
          const created = yield* sessions.get(Session.ID.make(metadata(started).recipient))
          expect(created.model).toEqual(ref("test/other#fast"))
          // The default profile is the first one.
          const first = yield* call(a, "interlink", {
            kind: "task",
            target_project: other,
            agent: "profiled",
            prompt: "work",
          })
          // Native creation records the default variant; the profile's provider and model are what P-3 chose.
          expect((yield* sessions.get(Session.ID.make(metadata(first).recipient))).model).toMatchObject({
            providerID: "test",
            id: "parent",
          })
          const before = (yield* rows()).length
          const gone = yield* call(a, "interlink", {
            kind: "task",
            target_project: other,
            agent: "profiled",
            model_profile: "gone",
            prompt: "work",
          })
          expect(gone.status).toBe("error")
          expect(text(gone)).toContain("missing")
          const odd = yield* call(a, "interlink", {
            kind: "task",
            target_project: other,
            agent: "profiled",
            model_profile: "odd",
            prompt: "work",
          })
          expect(odd.status).toBe("error")
          expect((yield* rows()).length).toBe(before)
        }),
      ),
    ),
  )

  enabled.live("discovery tells a cold project, a loaded verified one and a loaded incomplete one apart", () =>
    withDir((home) =>
      withDir((cold) =>
        withDir((broken) =>
          Effect.gen(function* () {
            const homeWhere = yield* location(home, starting)
            const a = yield* party(homeWhere, "principal")
            const sessions = yield* Session.Service
            // Loaded and verified: a profiled peer in the caller's own project.
            const warm = yield* sessions.create({
              location: homeWhere,
              agent: Agent.ID.make("profiled"),
              model: ref("test/parent"),
            })
            // Cold: a session in a project whose Location nothing has built.
            const coldWhere = yield* location(cold, starting)
            const asleep = yield* sessions.create({
              location: coldWhere,
              agent: Agent.ID.make("profiled"),
              model: ref("test/parent"),
            })
            // Loaded, but its configuration scan is incomplete.
            const bad = yield* party(yield* location(broken, { ...starting, plugins: [42] }), "principal")
            expect(yield* built(coldWhere)).toBe(false)
            const listed = text(yield* call(a, "session_status", { mode: "active" })).split("\n")
            const line = (id: string) => listed.find((item) => item.includes(id)) ?? ""
            expect(line(warm.id)).toContain("· profile one")
            expect(line(warm.id)).not.toContain("not verified")
            expect(line(asleep.id)).toContain("profile not verified (project not loaded)")
            expect(line(bad.session.id)).toContain("project loaded, but its plugins or configuration did not load")
            expect(line(bad.session.id)).not.toContain("project not loaded")
            // Listing never loads a project.
            expect(yield* built(coldWhere)).toBe(false)
            // A send loads the cold project and is admitted; the incomplete one stays refused with its own cause.
            const sent = yield* call(a, "interlink", { kind: "message", sessionID: asleep.id, prompt: "x" })
            expect(sent.status).toBe("completed")
            expect(yield* built(coldWhere)).toBe(true)
            const refused = yield* call(a, "interlink", { kind: "message", sessionID: bad.session.id, prompt: "x" })
            expect(text(refused)).toContain("have not loaded completely")
          }),
        ),
      ),
    ),
  )

  enabled.live("labels name the agent by its ID; a configured name with ':' and '@' changes nothing (C-6)", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, starting)
        const a = yield* party(where, "principal")
        const b = yield* party(where, "principal")
        // A display name that would break the composite and that the ID never shows.
        yield* Agent.Service.use((agents) =>
          agents.transform((editor) =>
            editor.update(Agent.ID.make("principal"), (agent) => {
              agent.name = AgentSchema.Name.make("Lead: P@1")
            }),
          ),
        ).pipe(Effect.provide(a.scoped))
        expect(
          yield* Agent.Service.use((agents) => agents.get(Agent.ID.make("principal"))).pipe(Effect.provide(a.scoped)),
        ).toMatchObject({
          name: "Lead: P@1",
        })
        const sent = yield* call(a, "interlink", { kind: "message", sessionID: b.session.id, prompt: "hello" })
        expect(sent.status).toBe("completed")
        // The receipt names the recipient from its current read, which carries the name; the label still uses the ID.
        expect(text(sent)).toContain(`principal:parent@`)
        expect(text(sent)).not.toContain("Lead")
        const [row] = (yield* rows()).filter((item) => item.id === metadata(sent).id)
        const header = row.payload?.text.split("\n", 1)[0] ?? ""
        expect(header).toContain(`from principal:parent@`)
        expect(header).not.toContain("Lead")
        const listed = text(yield* call(b, "session_status", { mode: "active" }))
        expect(listed.split("\n").find((line) => line.includes(a.session.id))).toContain(`principal:parent@`)
        expect(listed).not.toContain("Lead")
      }),
    ),
  )

  // CP-ocp-102's inventory guard x the B5 window. The window's per-peer identity is the home-global STORED read: no
  // Location is in its context, so P-2 returns its stored facts at the missing-Location step, before any inventory is
  // consulted. Every outgoing row therefore says catalog-unavailable whatever its project's health, while P-2, P-3 and
  // session_status in the peer's own settled Location verify it. This pins both reads side by side, plus the
  // fail-closed control (the injected inventory function, restored in ensuring), so the unknown view is never read as
  // the peer's health and the guard is never "fixed" through the view.
  enabled.live(
    "the home-global window view stays unverified beside a verified peer scope; an incomplete scope fails closed only there",
    () =>
      withDir((home) =>
        withDir((far) =>
          Effect.gen(function* () {
            const a = yield* party(yield* location(home, starting), "principal")
            const where = yield* location(far, starting)
            const plain = yield* party(where, "principal")
            const sessions = yield* Session.Service
            const warm = yield* sessions.create({
              location: where,
              agent: Agent.ID.make("profiled"),
              model: ref("test/parent"),
            })
            for (const peer of [plain.session, warm]) {
              const sent = yield* call(a, "interlink", { kind: "task", sessionID: peer.id, prompt: "work" })
              expect(sent.status).toBe("completed")
            }
            const service = yield* AcfInterlink.Service
            const unverified = { state: "unknown", reason: "catalog-unavailable" } as const
            const viewed = yield* InterlinkWindow.read(a.session.id)
            const identity = (view: typeof viewed, id: Session.ID) =>
              view.tasks.find((task) => task.holder === id)?.other?.identity
            const line = (lines: readonly string[], id: string) => lines.find((item) => item.includes(id)) ?? ""
            const status = Effect.map(call(a, "session_status", { mode: "active" }), (result) =>
              text(result).split("\n"),
            )

            // The global view: stored facts only, for the unprofiled and the profiled peer alike.
            expect(identity(viewed, plain.session.id)).toMatchObject({
              agentID: "principal",
              scope: "selection",
              profile: unverified,
            })
            expect(identity(viewed, warm.id)).toMatchObject({
              agentID: "profiled",
              scope: "selection",
              profile: unverified,
            })
            expect(identity(viewed, warm.id)?.selectedModel).toMatchObject({ providerID: "test", id: "parent" })

            // The peer's own settled Location: P-2 tells the two apart, P-3 reads both catalogs, and status shows
            // neither as unverified.
            expect((yield* service.identify(plain.session)).identity.profile).toEqual({ state: "none" })
            expect((yield* service.identify(warm)).identity.profile).toEqual({ state: "known", alias: "one" })
            for (const agent of ["principal", "profiled"]) {
              const catalog = yield* service.catalog(where, Agent.ID.make(agent))
              expect(catalog.read?.state).toBe("ready")
              expect(catalog.problem).toBeUndefined()
            }
            const healthy = yield* status
            expect(line(healthy, warm.id)).toContain("· profile one")
            for (const id of [plain.session.id, warm.id]) {
              expect(line(healthy, id)).toContain(id)
              expect(line(healthy, id)).not.toContain("not verified")
            }

            // Control: an incomplete inventory in that scope. Only the native reads there say so; the view never
            // carried the signal and does not move.
            const plugins = yield* Plugin.Service.pipe(Effect.provide(plain.scoped))
            const original = plugins.contextInventory!
            const mutable = plugins as { contextInventory?: typeof original }
            mutable.contextInventory = () => ({ ...original(), complete: false })
            yield* Effect.gen(function* () {
              expect((yield* service.identify(plain.session)).identity.profile).toEqual(unverified)
              expect((yield* service.identify(warm)).identity.profile).toEqual(unverified)
              const blocked = yield* service.catalog(where, Agent.ID.make("principal"))
              expect(blocked.read).toEqual({ state: "unavailable", reason: "catalog-unavailable" })
              const lines = yield* status
              for (const id of [plain.session.id, warm.id])
                expect(line(lines, id)).toContain(
                  "profile not verified (project loaded, but its plugins or configuration did not load completely)",
                )
              const again = yield* InterlinkWindow.read(a.session.id)
              expect(identity(again, plain.session.id)).toEqual(identity(viewed, plain.session.id))
              expect(identity(again, warm.id)).toEqual(identity(viewed, warm.id))
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  mutable.contextInventory = original
                }),
              ),
            )
            expect(plugins.contextInventory!().complete).toBe(true)
          }),
        ),
      ),
  )
})
