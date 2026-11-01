import { expect } from "bun:test"
import { LanguageModel } from "@opencode/ai"
import { OpenAIChat } from "@opencode/ai/protocols/openai-chat"
import type { ContextDomain, PresentedMessage, View } from "@opencode/plugin/effect/acf-context"
import type { ContextDomain as PromiseDomain } from "@opencode/plugin/promise/acf-context"
import { Plugin } from "@opencode/core/plugin"
import { Agent } from "@opencode/core/agent"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginPromise } from "@opencode/core/plugin/promise"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { ProjectTable } from "@opencode/core/project/sql"
import { Money } from "@opencode/schema/money"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextNotice } from "@opencode/core/acf/context/notice"
import { ContextStore } from "@opencode/core/acf/context/store"
import { convert } from "./a1.js"
import { ContextFixture } from "./fixture.js"
import { fixtureRows, template } from "./suite.js"
import { Effect, Layer, Option, Scope } from "effect"
import { makePluginRunnerTestLayer } from "../../plugin/fixture.js"
import { testEffect } from "../../lib/effect.js"
import { advance } from "../../lib/clock.js"

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "model", provider: "provider", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 100_000, output: 2_000 },
  },
)
const layer = makePluginRunnerTestLayer([
  SessionRunnerModel.node.replace(
    Layer.succeed(SessionRunnerModel.Service, SessionRunnerModel.Service.of({ resolve: () => Effect.succeed(model) })),
  ),
])
const it = testEffect(layer)
const setup = Effect.fn(function* () {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const location = yield* Location.Service
  const sessions = yield* Session.Service
  const agents = yield* Agent.Service
  yield* agents.transform((editor) => editor.update(ContextFixture.agent, () => {}))
  yield* db
    .insert(ProjectTable)
    .values({ id: location.project.id, worktree: location.directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
  const session = yield* sessions.create({
    id: Session.ID.make("ses_assembly"),
    location,
    agent: ContextFixture.agent,
    model: model.ref,
  })
  yield* ContextFixture.rows(
    session.id,
    fixtureRows().filter((row) => ["msg_user", "msg_text", "msg_tail"].includes(row.message.id)),
  )
  const context = yield* SessionContext.Service
  const load = (id = session.id) =>
    Effect.gen(function* () {
      const selected = yield* context.select(id)
      yield* InstructionState.prepare(db, bus, selected.instructions, id)
      return yield* context.load(selected)
    })
  return { db, bus, sessions, session, context, load, plugins: yield* Plugin.Service }
})

it.effect(
  "one Location registry joins actual plugin activation, load enrollment, hooks, commit, fork, revert and release",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const domains: ContextDomain[] = []
      const claims: string[] = []
      const events: string[] = []
      yield* f.plugins.activate([
        {
          id: "assembly-owner",
          revision: "1",
          effect: (ctx) =>
            Effect.gen(function* () {
              if (!ctx.context) throw new Error("Actual plugin activation lacks the composed domain")
              const domain = ctx.context
              domains.push(domain)
              const run = Effect.runPromiseWith(yield* Effect.context<Scope.Scope>())
              yield* domain
                .register(
                  ContextFixture.registration({
                    labels: template,
                    owns: (id) =>
                      Effect.promise(() => run(domain.view(id, { presented: false }))).pipe(
                        Effect.map(() => {
                          claims.push(id)
                          return true
                        }),
                      ),
                    hooks: {
                      ...ContextFixture.hooks,
                      lifecycle: (event) =>
                        Effect.sync(() => {
                          events.push(event.type)
                        }),
                    },
                  }),
                )
                .pipe(Effect.orDie)
            }),
        },
      ])
      expect((yield* f.plugins.list())[0]?.state.status).toBe("active")
      const domain = domains[0]!
      const owners = yield* ContextOwners.Service
      const hooks = yield* ContextHooks.Service
      expect(owners.owned("assembly-owner", "icm")).toBe(true)
      const first = yield* f.load()
      expect(claims).toEqual([f.session.id])
      const state = (yield* ContextStore.session(f.db, f.session.id))!
      expect(first.presentation?.state).toEqual(state)
      expect(
        Option.isSome(
          yield* hooks.call(state, "lifecycle", (hook) =>
            hook.lifecycle({ type: "reconcile", sessionID: f.session.id }),
          ),
        ),
      ).toBe(true)
      const committed = yield* domain.commit(f.session.id, {
        base: state.revision,
        author: { kind: "operator" },
        records: [
          {
            kind: "carrier",
            id: "assembly-summary",
            anchor: SessionMessage.ID.make("msg_user"),
            text: "managed summary",
          },
          { kind: "omit", id: "assembly-omit", unit: "assembly-summary", intervals: [{ lo: 2, hi: 2 }] },
        ],
      })
      expect(committed.ok).toBe(true)
      const loaded = yield* f.load()
      expect(loaded.messages.some((row) => row.id === "ctx_assembly-summary")).toBe(true)
      expect(loaded.messages.some((row) => row.id === "msg_text")).toBe(false)
      const view = yield* domain.view(f.session.id, { presented: true, boundary: model.ref })
      expect(view.rows.find((row) => row.id === "msg_tail")?.ordinal).toBe(2)
      const converted = convert({
        rows: loaded.messages.map((message) => ({ seq: 0, message })),
        labels: loaded.presentation!.labels,
        items: loaded.presentation!.items,
        model: model.ref,
      })
      expect(JSON.stringify(converted.messages)).toContain(template.prefix + "0002")
      expect(
        String((yield* domain.bodies(f.session.id, [SessionMessage.ID.make("msg_text")], { presented: false }))[0]?.id),
      ).toBe("msg_text")
      expect(yield* domain.readings(f.session.id, {})).toEqual([])
      const fork = yield* f.bus.publish(SessionEvent.Forked, {
        sessionID: Session.ID.make("ses_assembly_child"),
        parentID: f.session.id,
        boundary: { type: "through", messageID: SessionMessage.ID.make("msg_tail") },
      })
      const child = fork.data.sessionID
      expect((yield* f.load(child)).messages.some((row) => row.id === "ctx_assembly-summary")).toBe(true)
      yield* advance(() => events.includes("fork"))
      const tail = SessionMessage.ID.make(`${SessionMessage.ID.fromEvent(fork.id)}_24`)
      yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: child, to: tail })
      expect((yield* domain.view(child, { presented: false })).records).toEqual([])
      expect((yield* f.load(child)).messages.some((row) => row.id.endsWith("_2"))).toBe(true)
      yield* domain.release(f.session.id)
      const released = yield* f.load()
      expect(released.presentation).toBeUndefined()
      expect(released.messages).toEqual(yield* SessionHistory.load(f.db, f.session.id, model.ref))
      expect(yield* domain.reenroll(f.session.id)).toEqual({ ok: true })
      expect((yield* f.load()).presentation).toBeDefined()
      expect(claims).toEqual([f.session.id, f.session.id])
      expect(events).toContain("release")
    }),
)

it.effect("a compaction owner callback's fresh composed view sees the completed native row and boundary", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const seen: Array<{ view: View; bodies: readonly PresentedMessage[] }> = []
    yield* f.plugins.activate([
      {
        id: "compaction-owner",
        revision: "1",
        effect: (ctx) =>
          Effect.gen(function* () {
            const domain = ctx.context!
            yield* domain
              .register(
                ContextFixture.registration({
                  labels: template,
                  hooks: {
                    ...ContextFixture.hooks,
                    lifecycle: (event) =>
                      event.type !== "compaction"
                        ? Effect.void
                        : Effect.gen(function* () {
                            const view = yield* domain.view(event.sessionID, { presented: true, boundary: "latest" })
                            const bodies = yield* domain.bodies(event.sessionID, undefined, {
                              presented: true,
                              boundary: "latest",
                            })
                            seen.push({ view, bodies })
                          }),
                  },
                }),
              )
              .pipe(Effect.orDie)
          }),
      },
    ])
    yield* f.load()
    const event = yield* f.bus.publish(SessionEvent.Compaction.Ended, {
      sessionID: f.session.id,
      reason: "manual",
      text: "fresh summary",
      model: model.ref,
      cost: Money.USD.make(0),
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    yield* advance(() => seen.length === 1)
    expect(seen[0]?.view.population?.boundary).toBe(event.durable.seq)
    expect(seen[0]?.view.rows[0]?.id).toBe(SessionMessage.ID.fromEvent(event.id))
    expect(seen[0]?.bodies[0]?.type).toBe("compaction")
    const completed = seen[0]?.bodies[0]
    expect(completed?.type === "compaction" && completed.status).toBe("completed")
  }),
)

it.effect("ordinary plugin activation exposes ctx.context without enrollment or changing the actual runner load", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const domains: Array<ContextDomain | undefined> = []
    yield* f.plugins.activate([
      {
        id: "stock-observer",
        revision: "1",
        effect: (ctx) =>
          Effect.sync(() => {
            domains.push(ctx.context)
          }),
      },
    ])
    // The real host supplies the optional capability to ALL activations; merely receiving it claims no session.
    expect(domains[0]).toBeDefined()
    const loaded = yield* f.load()
    expect(loaded.presentation).toBeUndefined()
    expect(yield* ContextStore.session(f.db, f.session.id)).toBeUndefined()
    const raw = yield* SessionHistory.load(f.db, f.session.id, model.ref)
    expect(JSON.stringify(loaded.messages)).toBe(JSON.stringify(raw))
    expect(JSON.stringify(yield* f.sessions.context(f.session.id))).toBe(JSON.stringify(raw))
  }),
)

it.effect("the Promise adapter exposes the same complete assembled domain and enrollment registry", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const domains: PromiseDomain[] = []
    const plugin = PluginPromise.fromPromise({
      id: "promise-owner",
      async setup(ctx) {
        if (!ctx.context) throw new Error("Promise plugin lacks the composed domain")
        domains.push(ctx.context)
        await ctx.context.register({
          owner: "icm",
          api: 1,
          labels: template,
          owns: async (id) => {
            await ctx.context!.view(id, { presented: false })
            return true
          },
          hooks: {
            preRender: async () => {},
            project: async () => ({ figure: 1, overTrigger: false }),
            floor: async () => ({}),
            prepared: async () => {},
            lifecycle: async () => {},
          },
        })
      },
    })
    yield* f.plugins.activate([{ id: plugin.id, revision: "1", effect: plugin.effect }])
    expect((yield* f.load()).presentation).toBeDefined()
    const domain = domains[0]!
    expect((yield* Effect.promise(() => domain.view(f.session.id, { presented: false }))).owner).toBe("icm")
    expect(
      (yield* Effect.promise(() => domain.bodies(f.session.id, undefined, { presented: false }))).length,
    ).toBeGreaterThan(0)
    expect(yield* Effect.promise(() => domain.readings(f.session.id, {}))).toEqual([])
    yield* Effect.promise(() => domain.release(f.session.id))
    expect((yield* f.load()).presentation).toBeUndefined()
    expect(yield* Effect.promise(() => domain.reenroll(f.session.id))).toEqual({ ok: true })
  }),
)

it.effect(
  "no-binding plugin contexts omit the domain; loaded owner state drives status notices without a second state read",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      expect("context" in (yield* PluginHost.make(f.plugins))).toBe(false)
      const domains: ContextDomain[] = []
      yield* f.plugins.activate([
        {
          id: "notice-owner",
          revision: "1",
          effect: (ctx) =>
            Effect.gen(function* () {
              domains.push(ctx.context!)
              yield* ctx.context!.register(ContextFixture.registration({ labels: template })).pipe(Effect.orDie)
            }),
        },
      ])
      const loaded = yield* f.load()
      const domain = domains[0]!
      yield* domain.commit(f.session.id, {
        base: loaded.presentation!.revision,
        author: { kind: "operator" },
        records: [{ kind: "carrier", id: "notice", anchor: SessionMessage.ID.make("msg_user"), text: "summary" }],
      })
      yield* f.plugins.activate([])
      const inactive = yield* f.load()
      const owners = yield* ContextOwners.Service
      const deferred = yield* ContextNotice.store(f.db, f.bus, owners, inactive.presentation!.state, { reused: true })
      expect(deferred.status).toBe("deferred")
      const stored = yield* ContextNotice.store(f.db, f.bus, owners, inactive.presentation!.state, { reused: false })
      expect(stored.status).toBe("stored")
      if (stored.status === "stored" && "text" in stored.row) expect(stored.row.text).toContain("icm not loaded")
      expect(
        (yield* ContextNotice.store(f.db, f.bus, owners, inactive.presentation!.state, { reused: false })).status,
      ).toBe("existing")
    }),
)
