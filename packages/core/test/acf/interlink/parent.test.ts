// CP-ocp-111: a subagent that may delegate messages its own parent, through the real graph. P1 presence, P2 the send,
// P3 the send bound and the wake rule, P5 notices, P6 restart, P7 do no harm, P8 text. The run-level proof (P4) is in
// track-e-cp111.test.ts. Every case has a confusable control.
import path from "path"
import fs from "node:fs/promises"
import { beforeEach, describe, expect } from "bun:test"
import { and, eq, sql } from "drizzle-orm"
import { Deferred, Effect, Fiber } from "effect"
import { Info } from "@opencode/schema/config"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkIdentity } from "@opencode/core/acf/interlink/identity"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigIntegration } from "@opencode/core/config/integration"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { RelativePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionInboxTable, SessionTable } from "@opencode/core/session/sql"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Tool } from "@opencode/core/tool"
import { initGit } from "../../fixture/git"
import {
  asked,
  call,
  enabled,
  eventually,
  execution,
  gotten,
  location,
  party,
  ref,
  reply,
  scope,
  spied,
  step,
  text,
  withDir,
  withSettings,
  type Party,
} from "./harness"

const Table = InterlinkSql.InterlinkTable
const unbounded = withSettings({ bootStageMs: -1 })

beforeEach(() => {
  execution.running.clear()
  execution.stopping.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
  execution.hold = undefined
  gotten.length = 0
})

type Rule = { readonly action: string; readonly resource: string; readonly effect: "allow" | "ask" | "deny" }
const interlink: Rule = { action: "interlink", resource: "*", effect: "allow" }
/** Partner-like: may delegate, to named agents only (a deny on `*`, then named allows). */
const delegates: readonly Rule[] = [
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "subagent", resource: "associate", effect: "allow" },
  { action: "subagent", resource: "partner", effect: "allow" },
]
const noDelegation: readonly Rule[] = [{ action: "subagent", resource: "*", effect: "deny" }]

const config = (
  input: {
    readonly extra?: Partial<Record<"principal" | "partner", readonly Rule[]>>
    readonly permissions?: readonly Rule[]
    readonly on?: boolean
    readonly attached?: boolean
    readonly defaultAgent?: string
  } = {},
) => ({
  ...(input.permissions === undefined ? {} : { permissions: input.permissions }),
  ...(input.defaultAgent === undefined ? {} : { default_agent: input.defaultAgent }),
  agents: {
    principal: { mode: "primary", model: "test/parent", permissions: [interlink, ...(input.extra?.principal ?? [])] },
    other: { mode: "primary", model: "test/parent", permissions: [interlink] },
    partner: { mode: "subagent", model: "test/parent", permissions: [...delegates, ...(input.extra?.partner ?? [])] },
    associate: { mode: "subagent", model: "test/parent", permissions: [...noDelegation] },
  },
  experimental: {
    interlink: { enabled: input.on ?? true },
    ...(input.attached === undefined ? {} : { subagent_attached_return: input.attached }),
  },
})

type Child = Party & { readonly release: Deferred.Deferred<void> }

/**
 * A subagent session of `of`. With a Job (the default, foreground) it runs as native delegation records it: the Job's
 * ID is the child's session ID, and its caller is the session's parent (`subagent.ts:180-183`, `:286-298`).
 */
const child = Effect.fn("InterlinkTest.child")(function* (
  of: Party,
  agent: string,
  options: {
    readonly job?: "foreground" | "background" | "none"
    readonly permissions?: Permission.Ruleset
    readonly marker?: { readonly messageID: string; readonly callID: string }
  } = {},
) {
  const sessions = yield* Session.Service
  const session = yield* sessions.create({
    parentID: of.session.id,
    agent: Agent.ID.make(agent),
    model: ref("test/parent"),
    ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
  })
  if (options.marker !== undefined)
    yield* Database.Service.use(({ db }) =>
      db
        .update(SessionTable)
        .set({ metadata: { subagent_call: { ...options.marker! } } })
        .where(eq(SessionTable.id, session.id))
        .run()
        .pipe(Effect.orDie),
    )
  const scoped = yield* scope(session)
  const registry = yield* Tool.Service.pipe(Effect.provide(scoped))
  const release = yield* Deferred.make<void>()
  const job = options.job ?? "foreground"
  if (job !== "none") {
    const jobs = yield* Job.Service
    yield* jobs.attach({
      id: session.id,
      type: "subagent",
      recovery: {
        kind: "subagent",
        parentSessionID: of.session.id,
        childSessionID: session.id,
        agent,
        description: "child",
      },
      run: Deferred.await(release).pipe(Effect.as("done")),
    })
    if (job === "background") yield* jobs.background(session.id)
  }
  return { session, scoped, registry, agent, release } satisfies Child
})

/** Ends a child's Job and waits until the registry no longer reports it running. */
const finish = (of: Child) =>
  Effect.gen(function* () {
    yield* Deferred.succeed(of.release, undefined)
    const jobs = yield* Job.Service
    yield* eventually(jobs.get(of.session.id).pipe(Effect.map((info) => info?.status !== "running")))
  })

/** What a request of the session offers (native snapshot) and sends (after the session context hooks). */
const request = Effect.fn("InterlinkTest.request")(function* (from: Party) {
  const service = yield* AcfInterlink.Service
  const agent = yield* Agent.Service.use((agents) => agents.get(Agent.ID.make(from.agent))).pipe(
    Effect.provide(from.scoped),
  )
  const session = yield* service.session(from.session.id)
  const snapshot = yield* from.registry.snapshot(Permission.merge(agent!.permissions, session?.permissions ?? []))
  const hooks = yield* PluginHooks.Service.pipe(Effect.provide(from.scoped))
  const offered = snapshot.definitions.map((definition) => definition.name)
  const trigger = (names: readonly string[]) =>
    Effect.gen(function* () {
      gotten.length = 0
      const event = yield* hooks.trigger("session", "context", {
        sessionID: from.session.id,
        agent: Agent.ID.make(from.agent),
        model: Model.Ref.parse("test/parent"),
        system: [],
        messages: [],
        options: {},
        tools: Object.fromEntries(
          snapshot.definitions
            .filter((definition) => names.includes(definition.name))
            .map((definition) => [definition.name, { description: definition.description, input: {} }]),
        ),
      })
      return { tools: event.tools, reads: gotten.filter((id) => id === from.session.id).length }
    })
  const event = yield* trigger(offered)
  // The same request without interlink_parent: other plugins' own reads, which the branch must not add to.
  const without = yield* trigger(offered.filter((name) => name !== InterlinkText.parentName))
  return { offered, sent: event.tools, reads: event.reads - without.reads, without: without.tools }
})

/** Writes one native `subagent` tool part into the session, still running, as the runner's projected events do. */
const runningCall = Effect.fn("InterlinkTest.runningCall")(function* (
  of: Party,
  id: string,
  input: Record<string, unknown>,
) {
  const bus = yield* Bus.Service
  const assistantMessageID = yield* step(of.session.id, of.agent)
  yield* bus.publish(SessionEvent.Tool.Input.Started, {
    sessionID: of.session.id,
    assistantMessageID,
    id,
    name: "subagent",
  })
  yield* bus.publish(SessionEvent.Tool.Called, {
    sessionID: of.session.id,
    assistantMessageID,
    id,
    input,
    executed: true,
  })
  return assistantMessageID
})

const rowsTo = (recipient: Session.ID) =>
  Database.Service.use(({ db }) =>
    db.select().from(Table).where(eq(Table.recipient_session, recipient)).all().pipe(Effect.orDie),
  ).pipe(Effect.catchCause(() => Effect.succeed([] as InterlinkSql.Row[])))

const rowsFrom = (sender: Session.ID) =>
  Database.Service.use(({ db }) =>
    db.select().from(Table).where(eq(Table.sender_session, sender)).all().pipe(Effect.orDie),
  ).pipe(Effect.catchCause(() => Effect.succeed([] as InterlinkSql.Row[])))

const inbox = (sessionID: Session.ID) => Session.Service.use((sessions) => sessions.inbox(sessionID))

const send = (from: Party, prompt: string, extra: Record<string, unknown> = {}) =>
  call(from, "interlink_parent", { prompt, ...extra })

const ok = (result: { readonly status?: string; readonly error?: unknown }) => result.error === undefined

describe("CP-ocp-111 P1: who has interlink_parent", () => {
  enabled.live(
    "a delegating subagent carries it; the same agent top-level, a non-delegator and a session deny do not",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          const partner = yield* child(principal, "partner")
          const got = yield* request(partner)
          expect(got.offered).toContain(InterlinkText.parentName)
          expect(got.sent[InterlinkText.parentName]?.description).toBe(InterlinkText.parent.description)
          // The same agent as a top-level session: offered by native presence, removed by the hook.
          const top = yield* request(yield* party(where, "partner"))
          expect(top.offered).toContain(InterlinkText.parentName)
          expect(top.sent[InterlinkText.parentName]).toBeUndefined()
          // A Principal keeps its peer tools and loses only this one.
          const own = yield* request(principal)
          expect(own.sent[InterlinkText.parentName]).toBeUndefined()
          expect(own.sent[InterlinkText.name]).toBeDefined()
          expect(own.sent[InterlinkText.statusName]).toBeDefined()
          // A child that cannot delegate, by its agent or by its session's rules: native presence never offers it.
          expect((yield* request(yield* child(principal, "associate"))).offered).not.toContain(InterlinkText.parentName)
          const denied = yield* child(principal, "partner", { permissions: [...noDelegation] })
          expect((yield* request(denied)).offered).not.toContain(InterlinkText.parentName)
        }),
      ),
  )

  const cases: ReadonlyArray<{
    readonly name: string
    readonly kept: boolean
    readonly config: Parameters<typeof config>[0]
    readonly session?: Permission.Ruleset
  }> = [
    {
      name: "a global literal interlink_parent deny",
      kept: false,
      config: { permissions: [{ action: "interlink_parent", resource: "*", effect: "deny" }] },
    },
    {
      name: "an agent's literal interlink_parent deny",
      kept: false,
      config: { extra: { partner: [{ action: "interlink_parent", resource: "*", effect: "deny" }] } },
    },
    {
      name: "an agent's interlink* deny",
      kept: false,
      config: { extra: { partner: [{ action: "interlink*", resource: "*", effect: "deny" }] } },
    },
    {
      name: "a session's interlink* deny",
      kept: false,
      config: {},
      session: [{ action: "interlink*", resource: "*", effect: "deny" }],
    },
    { name: "Interlink off", kept: false, config: { on: false } },
    // S12 places the default after a global wildcard-action rule (`config/plugin/agent.ts:89-103`): the allow wins.
    {
      name: "a global interlink* deny alone",
      kept: true,
      config: { permissions: [{ action: "interlink*", resource: "*", effect: "deny" }] },
    },
    // A literal global rule for the action anchors the default before it, so a later global wildcard deny wins.
    {
      name: "a global resource-scoped interlink_parent literal, then a global interlink* deny",
      kept: false,
      config: {
        permissions: [
          { action: "interlink_parent", resource: "principal", effect: "allow" },
          { action: "interlink*", resource: "*", effect: "deny" },
        ],
      },
    },
    {
      name: "a plain interlink deny (another action)",
      kept: true,
      config: { extra: { partner: [{ action: "interlink", resource: "*", effect: "deny" }] } },
    },
    {
      name: "a per-parent deny (refused at the call)",
      kept: true,
      config: { extra: { partner: [{ action: "interlink_parent", resource: "principal", effect: "deny" }] } },
    },
  ]
  for (const item of cases)
    enabled.live(`${item.name}: ${item.kept ? "kept" : "removed"}`, () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config(item.config))
          const principal = yield* party(where, "principal")
          const partner = yield* child(
            principal,
            "partner",
            item.session === undefined ? {} : { permissions: item.session },
          )
          const got = yield* request(partner)
          expect(got.sent[InterlinkText.parentName] !== undefined).toBe(item.kept)
        }),
      ),
    )
})

describe("CP-ocp-111 P2: the send", () => {
  enabled.live(
    "reaches the direct parent as a steer labelled 'your subagent'; a grandchild reaches only its own parent",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          const partner = yield* child(principal, "partner")
          const sibling = yield* child(principal, "partner")
          const result = yield* send(partner, "a question while I keep working")
          expect(ok(result)).toBe(true)
          expect(text(result)).toContain("Accepted message")
          const meta = result.metadata as Record<string, unknown>
          expect(meta.recipient).toBe(principal.session.id)
          expect(meta.kind).toBe("message")
          // The parent's label names its project as `interlink` rows do, by name, from the sender's frozen identity.
          const read = yield* (yield* AcfInterlink.Service).stored(principal.session)
          expect(read.projectLabel).toBeDefined()
          expect(read.projectLabel).not.toBe(principal.session.projectID)
          expect(meta.recipientLabel).toBe(
            InterlinkIdentity.label({
              ...InterlinkIdentity.stored(principal.session),
              projectLabel: read.projectLabel,
            }),
          )
          expect(text(result)).toContain(`@${read.projectLabel}:${principal.session.id}`)
          const waiting = yield* inbox(principal.session.id)
          expect(waiting).toHaveLength(1)
          const item = waiting[0]!
          expect(item.delivery).toBe("steer")
          expect(item.type === "synthetic" ? item.payload.text.split("\n")[0] : "").toContain(" · your subagent · ")
          expect(item.type === "synthetic" ? item.payload.text : "").toContain("a question while I keep working")
          // A grandchild: its parent is the partner, not the Principal; the sibling receives nothing.
          const grandchild = yield* child(partner, "partner")
          execution.running.add(partner.session.id)
          expect(ok(yield* send(grandchild, "for my own parent"))).toBe(true)
          expect((yield* rowsTo(partner.session.id)).map((row) => row.sender_session)).toEqual([grandchild.session.id])
          expect(yield* inbox(principal.session.id)).toHaveLength(1)
          expect(yield* inbox(sibling.session.id)).toHaveLength(0)
        }),
      ),
  )

  enabled.live(
    "the receipt names a synchronous call to the sender, a joined call, a call to another child, or neither",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          // A new child names its creating call by its `subagent_call` marker.
          const messageID = yield* runningCall(principal, "call_new", { agent: "partner", prompt: "work" })
          const created = yield* child(principal, "partner", { marker: { messageID, callID: "call_new" } })
          execution.running.add(principal.session.id)
          expect(text(yield* send(created, "one"))).toContain(InterlinkText.parent.receipt.waitingForYou)
          // A call that joined (or reused) a child names it by its input's sessionID.
          const joined = yield* child(principal, "partner")
          yield* runningCall(principal, "call_join", { sessionID: joined.session.id, prompt: "more" })
          expect(text(yield* send(joined, "two"))).toContain(InterlinkText.parent.receipt.waitingForYou)
          // The parent's running call is to another child.
          const other = yield* child(principal, "partner")
          const third = text(yield* send(other, "three"))
          expect(third).toContain(InterlinkText.parent.receipt.waitingOnOther)
          expect(third).not.toContain(InterlinkText.parent.receipt.waitingForYou)
          // No running call, an idle top-level parent: CP-103's own line, and no waiting line.
          const idle = yield* party(where, "principal")
          const background = yield* child(idle, "partner", { job: "background" })
          const fourth = text(yield* send(background, "four"))
          expect(fourth).toContain(InterlinkText.receipt.started)
          expect(fourth).not.toContain(InterlinkText.parent.receipt.waitingForYou)
          expect(fourth).not.toContain(InterlinkText.parent.receipt.waitingOnOther)
        }),
      ),
  )

  enabled.live("refusals write no row: no parent, delegation denied at entry, the parent denied; controls send", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(
          dir,
          config({ extra: { partner: [{ action: "interlink_parent", resource: "other", effect: "deny" }] } }),
        )
        const principal = yield* party(where, "principal")
        // A stale tool list in a top-level session reaches the executor (the request hook removed it).
        const top = yield* party(where, "partner")
        expect(text(yield* send(top, "x"))).toContain(InterlinkText.parent.refusal.noParent)
        // A request's tool snapshot keeps its executor after delegation is denied (GPT M03): refused at entry.
        const stale = yield* child(principal, "partner", { permissions: [...noDelegation] })
        expect(text(yield* send(stale, "x"))).toContain(InterlinkText.parent.refusal.notDelegating)
        // A per-parent deny: the tool stays and this parent is refused.
        const otherParent = yield* party(where, "other")
        const toOther = yield* child(otherParent, "partner")
        expect(text(yield* send(toOther, "x"))).toContain(InterlinkText.parent.refusal.parentDenied)
        for (const sender of [top, stale, toOther]) expect(yield* rowsFrom(sender.session.id)).toHaveLength(0)
        // Controls: the same agent, delegating, to a parent it is not denied.
        const control = yield* child(principal, "partner")
        expect(ok(yield* send(control, "x"))).toBe(true)
      }),
    ),
  )

  for (const change of [false, true])
    enabled.live(
      `a snapshot taken before the reload: ${change ? "the sender's switch off, refused at entry" : "on control, sent"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(dir, config())
            const principal = yield* party(where, "principal")
            const partner = yield* child(principal, "partner")
            const snapshot = yield* partner.registry.snapshot()
            yield* Effect.promise(() =>
              Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config({ on: !change }))),
            )
            yield* configReload(partner.scoped)
            const result = yield* snapshot
              .execute({
                sessionID: partner.session.id,
                agent: Agent.ID.make("partner"),
                messageID: yield* step(partner.session.id, "partner"),
                call: { type: "tool-call", id: "call_switch", name: InterlinkText.parentName, input: { prompt: "x" } },
              })
              .pipe(
                Effect.map((value) => ({ error: false, output: String(value.output) })),
                Effect.catchTag("Tool.Error", (error) => Effect.succeed({ error: true, output: error.message })),
              )
            expect(result.error).toBe(change)
            if (change) expect(result.output).toContain(InterlinkText.refusal.senderOff)
            expect(yield* rowsFrom(partner.session.id)).toHaveLength(change ? 0 : 1)
          }),
        ),
    )

  for (const switched of [true, false])
    enabled.live(
      `after an ask the parent's agent is read again: ${switched ? "changed, refused" : "unchanged, sent"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(
              dir,
              config({ extra: { partner: [{ action: "interlink_parent", resource: "*", effect: "ask" }] } }),
            )
            const principal = yield* party(where, "principal")
            const partner = yield* child(principal, "partner")
            const fiber = yield* send(partner, "after the ask").pipe(Effect.forkChild)
            const ask = yield* asked(partner.scoped, InterlinkText.parentAction)
            if (switched)
              yield* Database.Service.use(({ db }) =>
                db
                  .update(SessionTable)
                  .set({ agent: Agent.ID.make("other") })
                  .where(eq(SessionTable.id, principal.session.id))
                  .run()
                  .pipe(Effect.orDie),
              )
            // A new model of the same agent is not a change here: the resource is the bare agent.
            if (!switched)
              yield* Database.Service.use(({ db }) =>
                db
                  .update(SessionTable)
                  .set({ model: { providerID: "test", id: "other-model" } as never })
                  .where(eq(SessionTable.id, principal.session.id))
                  .run()
                  .pipe(Effect.orDie),
              )
            yield* reply(partner.scoped, ask.id, "once")
            const result = yield* Fiber.join(fiber)
            expect(ok(result)).toBe(!switched)
            if (switched) expect(text(result)).toContain(InterlinkText.refusal.changed)
            expect(yield* rowsFrom(partner.session.id)).toHaveLength(switched ? 0 : 1)
          }),
        ),
    )

  const limited = withSettings({ pairLimit: 1 })
  for (const switched of [true, false])
    limited.live(
      `after the pair-limit reset ask the parent's agent is read again: ${switched ? "changed, refused" : "unchanged, sent"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const where = yield* location(dir, config())
            const principal = yield* party(where, "principal")
            const partner = yield* child(principal, "partner")
            expect(ok(yield* send(partner, "first"))).toBe(true)
            const fiber = yield* send(partner, "past the limit").pipe(Effect.forkChild)
            const ask = yield* asked(partner.scoped, InterlinkText.resetAction)
            if (switched)
              yield* Database.Service.use(({ db }) =>
                db
                  .update(SessionTable)
                  .set({ agent: Agent.ID.make("other") })
                  .where(eq(SessionTable.id, principal.session.id))
                  .run()
                  .pipe(Effect.orDie),
              )
            yield* reply(partner.scoped, ask.id, "once")
            const result = yield* Fiber.join(fiber)
            expect(ok(result)).toBe(!switched)
            if (switched) expect(text(result)).toContain(InterlinkText.refusal.changed)
            expect(yield* rowsFrom(partner.session.id)).toHaveLength(switched ? 1 : 2)
          }),
        ),
    )

  /** A top-level parent created with no agent, as native `Session.create` allows: it runs as the project's default. */
  const unsetParent = Effect.fn("InterlinkTest.unsetParent")(function* (where: Location.Ref) {
    const session = yield* Session.Service.use((sessions) =>
      sessions.create({ location: where, model: ref("test/parent") }),
    )
    expect(session.agent).toBeUndefined()
    const scoped = yield* scope(session)
    const registry = yield* Tool.Service.pipe(Effect.provide(scoped))
    return { session, scoped, registry, agent: "principal" } satisfies Party
  })

  // Associate-GPT's CP-111 audit (ISC 745): a parent with no stored agent was authorized as the resource "".
  for (const denied of [true, false])
    enabled.live(
      `a parent with no stored agent is judged as its project's default: ${denied ? "denied, refused" : "allowed, sent"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const deny = {
              action: "interlink_parent",
              resource: denied ? "principal" : "other",
              effect: "deny",
            } as const
            const where = yield* location(dir, config({ defaultAgent: "principal", extra: { partner: [deny] } }))
            const parent = yield* unsetParent(where)
            const partner = yield* child(parent, "partner")
            const result = yield* send(partner, "to my parent")
            expect(ok(result)).toBe(!denied)
            if (denied) expect(text(result)).toContain(InterlinkText.parent.refusal.parentDenied)
            expect(yield* rowsFrom(partner.session.id)).toHaveLength(denied ? 0 : 1)
            expect(yield* inbox(parent.session.id)).toHaveLength(denied ? 0 : 1)
            // Its label names the agent it runs as, not "unknown agent".
            if (!denied) expect((result.metadata as Record<string, unknown>).recipientLabel).toContain("principal")
            // Control: the same agent stored explicitly is judged the same way.
            const explicit = yield* child(yield* party(where, "principal"), "partner")
            expect(ok(yield* send(explicit, "to my parent"))).toBe(!denied)
          }),
        ),
    )

  /** Rewrites the Location's configuration and reloads it in place, as an edit to `opencode.json` would. */
  const reconfigure = (dir: string, scoped: Party["scoped"], input: Parameters<typeof config>[0]) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config(input))))
      yield* configReload(scoped)
      // The reload reaches the agent catalog asynchronously (and later with CP-ocp-102's profile scope); the case is
      // about a default already changed when the ask is answered, so wait until the catalog shows it.
      const next = input?.defaultAgent
      if (next !== undefined)
        yield* eventually(
          Agent.Service.use((agents) => agents.select()).pipe(
            Effect.map((selected) => selected.info?.id === next),
            Effect.provide(scoped),
          ),
        )
    })

  // Associate-GPT's CP-111 audit (ISC 747): the default changes while an ask waits; the stored agent stays unset.
  for (const changed of [true, false])
    enabled.live(
      `after the contact ask, a parent with no stored agent is read again: default ${changed ? "changed, refused" : "unchanged, sent"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const rules = [
              { action: "interlink_parent", resource: "*", effect: "ask" },
              { action: "interlink_parent", resource: "other", effect: "deny" },
            ] as const
            const input = { defaultAgent: "principal", extra: { partner: [...rules] } }
            const where = yield* location(dir, config(input))
            const parent = yield* unsetParent(where)
            const partner = yield* child(parent, "partner")
            const fiber = yield* send(partner, "while asked").pipe(Effect.forkChild)
            const ask = yield* asked(partner.scoped, InterlinkText.parentAction)
            if (changed) yield* reconfigure(dir, partner.scoped, { ...input, defaultAgent: "other" })
            yield* reply(partner.scoped, ask.id, "once")
            const result = yield* Fiber.join(fiber)
            expect(ok(result)).toBe(!changed)
            if (changed) expect(text(result)).toContain(InterlinkText.refusal.changed)
            expect(yield* rowsFrom(partner.session.id)).toHaveLength(changed ? 0 : 1)
          }),
        ),
    )

  const limitedOne = withSettings({ pairLimit: 1 })
  for (const changed of [true, false])
    limitedOne.live(
      `after the reset ask, a parent with no stored agent is read again: default ${changed ? "changed, refused" : "unchanged, sent"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const input = {
              defaultAgent: "principal",
              extra: { partner: [{ action: "interlink_parent", resource: "other", effect: "deny" } as const] },
            }
            const where = yield* location(dir, config(input))
            const parent = yield* unsetParent(where)
            const partner = yield* child(parent, "partner")
            expect(ok(yield* send(partner, "first"))).toBe(true)
            const fiber = yield* send(partner, "past the limit").pipe(Effect.forkChild)
            const ask = yield* asked(partner.scoped, InterlinkText.resetAction)
            if (changed) yield* reconfigure(dir, partner.scoped, { ...input, defaultAgent: "other" })
            yield* reply(partner.scoped, ask.id, "once")
            const result = yield* Fiber.join(fiber)
            expect(ok(result)).toBe(!changed)
            if (changed) expect(text(result)).toContain(InterlinkText.refusal.changed)
            expect(yield* rowsFrom(partner.session.id)).toHaveLength(changed ? 1 : 2)
          }),
        ),
    )

  // Associate-GPT's CP-111 audit, Q2 (C111-C-S02): a child is created in its parent's Location, but a session can move
  // later. Native `Moved` projection (`session/projector.ts:588-603`) moves the parent to another Location of the same
  // project, leaving the child where it was and its `parentID` unchanged, so the two can have different switches.
  for (const on of [false, true])
    enabled.live(
      `a parent moved to a Location ${on ? "with Interlink on: sent (control)" : "with Interlink off, the sender's still on: refused"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            // A nested Location in one Git project, not two unrelated projects.
            yield* Effect.promise(() => initGit(dir))
            const nested = path.join(dir, "nested")
            yield* Effect.promise(() => fs.mkdir(nested))
            const where = yield* location(dir, config())
            const destination = yield* location(nested, config({ on }))
            const principal = yield* party(where, "principal")
            const partner = yield* child(principal, "partner")
            const project = yield* Project.Service.use((projects) => projects.resolve(destination.directory))
            yield* Bus.Service.use((bus) =>
              bus.publish(SessionEvent.Moved, {
                sessionID: principal.session.id,
                projectID: project.id,
                location: destination,
                subpath: RelativePath.make(
                  path.relative(project.directory, destination.directory).replaceAll("\\", "/"),
                ),
              }),
            )
            const service = yield* AcfInterlink.Service
            const parent = (yield* service.session(principal.session.id))!
            const sender = (yield* service.session(partner.session.id))!
            expect(parent.location.directory).toBe(destination.directory)
            expect(sender.location.directory).toBe(where.directory)
            expect(sender.parentID).toBe(parent.id)
            expect(sender.projectID).toBe(parent.projectID)
            expect(yield* service.on(sender)).toBe(true)
            expect(yield* service.on(parent)).toBe(on)
            const result = yield* send(partner, "to a moved parent")
            expect(ok(result)).toBe(on)
            if (!on) expect(text(result)).toContain(InterlinkText.refusal.off(parent.id))
            expect(yield* rowsFrom(partner.session.id)).toHaveLength(on ? 1 : 0)
          }),
        ),
    )

  enabled.live("fields outside the schema never make a task, a queued input or another recipient", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config())
        const principal = yield* party(where, "principal")
        const other = yield* party(where, "other")
        const partner = yield* child(principal, "partner")
        const result = yield* send(partner, "only a message", {
          kind: "task",
          sessionID: other.session.id,
          delivery: "queue",
          task: "msg_nothing",
          cancel: "msg_nothing",
        })
        if (ok(result)) {
          const rows = yield* rowsFrom(partner.session.id)
          expect(rows.map((row) => [row.kind, row.recipient_session])).toEqual([["message", principal.session.id]])
          expect((yield* inbox(principal.session.id)).map((item) => item.delivery)).toEqual(["steer"])
        }
        expect(yield* inbox(other.session.id)).toHaveLength(0)
        expect((yield* rowsFrom(partner.session.id)).some((row) => row.kind === "task")).toBe(false)
      }),
    ),
  )
})

describe("CP-ocp-111 P3: a parent that is itself a subagent", () => {
  enabled.live("the send bound: its run must be going, not stopping, and waiting on this sender", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ attached: true }))
        const principal = yield* party(where, "principal")
        const orchestrator = yield* child(principal, "partner")
        // A synchronous child of a running subagent parent.
        expect(ok(yield* send(yield* child(orchestrator, "partner"), "sync"))).toBe(true)
        // A background child, attached return on (this Location).
        expect(ok(yield* send(yield* child(orchestrator, "partner", { job: "background" }), "background"))).toBe(true)
        // Its execution stopping.
        execution.stopping.add(orchestrator.session.id)
        expect(text(yield* send(yield* child(orchestrator, "partner"), "x"))).toContain(
          InterlinkText.parent.refusal.parentClosed,
        )
        execution.stopping.clear()
        // A sender not running in a Job (woken by its own callback): refused; the same to a top-level parent: sent.
        expect(text(yield* send(yield* child(orchestrator, "partner", { job: "none" }), "x"))).toContain(
          InterlinkText.parent.refusal.parentClosed,
        )
        expect(ok(yield* send(yield* child(principal, "partner", { job: "none" }), "x"))).toBe(true)
        // The parent's run has ended.
        const late = yield* child(orchestrator, "partner")
        yield* finish(orchestrator)
        expect(text(yield* send(late, "x"))).toContain(InterlinkText.parent.refusal.parentClosed)
      }),
    ),
  )

  enabled.live("the send bound: a background sender needs attached return on in its parent's Location", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ attached: false }))
        const principal = yield* party(where, "principal")
        const orchestrator = yield* child(principal, "partner")
        expect(text(yield* send(yield* child(orchestrator, "partner", { job: "background" }), "x"))).toContain(
          InterlinkText.parent.refusal.parentClosed,
        )
        // Control: a synchronous sender needs no attached return.
        expect(ok(yield* send(yield* child(orchestrator, "partner"), "x"))).toBe(true)
      }),
    ),
  )

  for (const off of [true, false])
    enabled.live(
      `the send bound is read again after an ask: attached return ${off ? "switched off meanwhile, refused" : "kept on, sent"}`,
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const ask = { partner: [{ action: "interlink_parent", resource: "*", effect: "ask" }] as const }
            const where = yield* location(dir, config({ attached: true, extra: ask }))
            const principal = yield* party(where, "principal")
            const orchestrator = yield* child(principal, "partner")
            const sender = yield* child(orchestrator, "partner", { job: "background" })
            const fiber = yield* send(sender, "while asked").pipe(Effect.forkChild)
            const pending = yield* asked(sender.scoped, InterlinkText.parentAction)
            if (off) {
              yield* Effect.promise(() =>
                Bun.write(path.join(dir, "opencode.json"), JSON.stringify(config({ attached: false, extra: ask }))),
              )
              yield* configReload(sender.scoped)
            }
            yield* reply(sender.scoped, pending.id, "once")
            const result = yield* Fiber.join(fiber)
            expect(ok(result)).toBe(!off)
            if (off) expect(text(result)).toContain(InterlinkText.parent.refusal.parentClosed)
            expect(yield* rowsFrom(sender.session.id)).toHaveLength(off ? 0 : 1)
          }),
        ),
    )

  enabled.live("the send bound: a parent under a Stop intent refuses; an unrelated Stop does not", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const where = yield* location(dir, config({ attached: true }))
        const principal = yield* party(where, "principal")
        const stopped = yield* child(principal, "partner")
        const running = yield* child(principal, "partner")
        const toStopped = yield* child(stopped, "partner")
        const toRunning = yield* child(running, "partner")
        execution.hold = yield* Deferred.make<void>()
        const stop = yield* SubagentJob.Service.use((jobs) => jobs.stop(stopped.session.id, { resume: false })).pipe(
          Effect.forkChild,
        )
        yield* eventually(Effect.sync(() => execution.interrupts.length === 1))
        expect(text(yield* send(toStopped, "x"))).toContain(InterlinkText.parent.refusal.parentClosed)
        expect(ok(yield* send(toRunning, "x"))).toBe(true)
        yield* Deferred.succeed(execution.hold, undefined)
        yield* Fiber.join(stop)
      }),
    ),
  )

  /** Admits a child's message directly, past the send bound, to see the wake rule alone. */
  const deliver = (from: Party, to: Session.ID) =>
    Effect.gen(function* () {
      const service = yield* AcfInterlink.Service
      const session = yield* service.session(from.session.id)
      return yield* service.deliver({
        kind: "message",
        sender: {
          sessionID: from.session.id,
          messageID: SessionMessage.ID.create(),
          callID: `call_${Math.random()}`,
          identity: InterlinkIdentity.stored(session!),
        },
        recipient: to,
        prompt: "phase",
        delivery: "steer",
        child: true,
      })
    })

  enabled.live(
    "the wake rule: a subagent parent is woken only while its Job runs and its execution is active, not stopping",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          const phases: ReadonlyArray<{
            readonly name: string
            readonly active: boolean
            readonly stopping?: boolean
            readonly job: "running" | "finished" | "none"
            readonly woken: boolean
          }> = [
            // Unready, or selecting after `quiesce` returned: the Job runs, the execution is idle.
            { name: "Job running, execution idle", active: false, job: "running", woken: false },
            // Running, held, or quiescing an execution still active: rung inside the run.
            { name: "Job running, execution active", active: true, job: "running", woken: true },
            { name: "Job running, execution stopping", active: true, stopping: true, job: "running", woken: false },
            { name: "Job settled, execution active", active: true, job: "finished", woken: false },
            { name: "no Job (an unrecovered parent)", active: false, job: "none", woken: false },
          ]
          for (const phase of phases) {
            const parent = yield* child(principal, "partner", { job: phase.job === "none" ? "none" : "foreground" })
            const sender = yield* child(parent, "partner")
            if (phase.job === "finished") yield* finish(parent)
            if (phase.active) execution.running.add(parent.session.id)
            if (phase.stopping) execution.stopping.add(parent.session.id)
            execution.wakes.length = 0
            yield* deliver(sender, parent.session.id)
            expect([phase.name, execution.wakes.includes(parent.session.id)]).toEqual([phase.name, phase.woken])
            // The message is stored either way.
            expect([phase.name, (yield* inbox(parent.session.id)).length]).toEqual([phase.name, 1])
          }
          // Control: an idle top-level recipient is woken, as in row 3.
          const idle = yield* party(where, "principal")
          const sender = yield* child(idle, "partner")
          execution.wakes.length = 0
          yield* deliver(sender, idle.session.id)
          expect(execution.wakes).toEqual([idle.session.id])
        }),
      ),
  )
})

describe("CP-ocp-111 P5: notices go only to top-level senders", () => {
  const fail = Effect.fn("InterlinkTest.fail")(function* (sessionID: Session.ID) {
    const bus = yield* Bus.Service
    yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
    yield* bus.publish(SessionEvent.Execution.Failed, {
      sessionID,
      error: { type: "api", message: "down", status: 503 },
    })
  })
  const promote = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      return yield* SessionInbox.promote(db, yield* Bus.Service, sessionID, "input")
    })
  const failures = (sessionID: Session.ID) =>
    Database.Service.use(({ db }) =>
      db
        .select()
        .from(Table)
        .where(and(eq(Table.recipient_session, sessionID), eq(Table.kind, "notice")))
        .all()
        .pipe(Effect.orDie),
    )

  enabled.live(
    "a parent's failed turn tells a top-level peer whose message it read, never the subagent that messaged it",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          const peer = yield* party(where, "principal")
          const partner = yield* child(principal, "partner")
          expect(ok(yield* send(partner, "from the child"))).toBe(true)
          expect(ok(yield* call(peer, "interlink", { sessionID: principal.session.id, prompt: "from the peer" }))).toBe(
            true,
          )
          expect(yield* promote(principal.session.id)).toBe(2)
          execution.wakes.length = 0
          yield* fail(principal.session.id)
          yield* eventually(failures(peer.session.id).pipe(Effect.map((found) => found.length === 1)))
          expect(yield* failures(partner.session.id)).toHaveLength(0)
          expect(yield* inbox(partner.session.id)).toHaveLength(0)
          expect(execution.wakes).not.toContain(partner.session.id)
          expect(execution.wakes).toContain(peer.session.id)
        }),
      ),
  )
})

describe("CP-ocp-111 P6: restart applies the same wake rule", () => {
  enabled.live(
    "after recovery a held subagent parent is rung; one finished, unrecovered or stopping is not started",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          const held = yield* child(principal, "partner")
          const finished = yield* child(principal, "partner")
          const unrecovered = yield* child(principal, "partner", { job: "none" })
          const stopping = yield* child(principal, "partner")
          yield* finish(finished)
          execution.running.add(held.session.id)
          execution.running.add(finished.session.id)
          execution.running.add(stopping.session.id)
          execution.stopping.add(stopping.session.id)
          const service = yield* AcfInterlink.Service
          // The table exists once anything has been sent.
          expect(ok(yield* send(yield* child(principal, "partner"), "make the table"))).toBe(true)
          execution.wakes.length = 0
          yield* service.afterRecovery({
            complete: true,
            wakes: new Set([held, finished, unrecovered, stopping, principal].map((item) => item.session.id)),
          })
          expect(execution.wakes.toSorted()).toEqual([held.session.id, principal.session.id].toSorted())
        }),
      ),
  )

  unbounded.live(
    "a lost admission to a subagent parent is collected by the stage and woken only if its run is live",
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          for (const live of [true, false]) {
            const where = yield* location(dir, config())
            const principal = yield* party(where, "principal")
            const parent = yield* child(principal, "partner")
            const sender = yield* child(parent, "partner")
            execution.running.add(parent.session.id)
            const id = (yield* send(sender, "lost").pipe(
              Effect.map((result) => result.metadata as Record<string, unknown>),
            )).id as SessionMessage.ID
            // A crash after the row and before its admission; the row is from before this boot.
            yield* Database.Service.use(({ db }) =>
              Effect.gen(function* () {
                yield* db.delete(SessionInboxTable).where(eq(SessionInboxTable.id, id)).run().pipe(Effect.orDie)
                yield* db
                  .update(Table)
                  .set({
                    admitted: "pending",
                    enqueued_seq: null,
                    time_admitted: null,
                    time_created: sql`${Table.time_created} - 60000`,
                  })
                  .where(eq(Table.id, id))
                  .run()
                  .pipe(Effect.orDie)
              }),
            )
            if (!live) execution.running.delete(parent.session.id)
            execution.wakes.length = 0
            const service = yield* AcfInterlink.Service
            const boot = yield* service.boot
            expect(boot.wakes.has(parent.session.id)).toBe(true)
            expect(execution.wakes).toEqual([])
            yield* service.afterRecovery(boot)
            expect([live, execution.wakes.includes(parent.session.id)]).toEqual([live, live])
            expect((yield* inbox(parent.session.id)).map((item) => item.id)).toEqual([id])
          }
        }),
      ),
  )
})

describe("CP-ocp-111 P7: do no harm", () => {
  spied.live("the request hook reads one session only where the tool is offered, none otherwise", () =>
    withDir((dir) =>
      withDir((offDir) =>
        Effect.gen(function* () {
          const where = yield* location(dir, config())
          const principal = yield* party(where, "principal")
          const own = yield* request(principal)
          expect(own.reads).toBe(1)
          // The Principal's request is its row-3 request: offered interlink_parent is gone, and every other tool is
          // exactly as the same request without it sends.
          expect(own.offered).toContain(InterlinkText.parentName)
          expect(own.sent[InterlinkText.parentName]).toBeUndefined()
          expect(JSON.stringify(own.sent)).toBe(JSON.stringify(own.without))
          expect((yield* request(yield* child(principal, "partner"))).reads).toBe(1)
          // Cannot delegate: not offered, the branch is not entered.
          expect((yield* request(yield* child(principal, "associate"))).reads).toBe(0)
          // Interlink off: no tool, and the hook does nothing.
          const off = yield* party(yield* location(offDir, config({ on: false })), "principal")
          const offRequest = yield* request(off)
          expect(offRequest.reads).toBe(0)
          expect(offRequest.offered).not.toContain(InterlinkText.parentName)
        }),
      ),
    ),
  )
})

describe("CP-ocp-111 P8: text", () => {
  enabled.live("the new and changed strings are exact", () =>
    Effect.sync(() => {
      expect(InterlinkText.description.split("\n")[0]).toBe(
        "Send tasks, returns and messages between top-level OpenCode sessions on this service; subagent sessions take no part.",
      )
      expect(InterlinkText.status.description).toContain(
        '"active": contactable top-level sessions with a turn in progress, then the 10 most recently active idle ones.',
      )
      expect(InterlinkText.refusal.disabled).toBe("Interlink is not enabled on this service.")
      expect(InterlinkText.refusal.subagentRecipient("ses_x")).toBe(
        "ses_x is a subagent session. Interlink connects top-level sessions. To reach a subagent of yours, send it a follow-up with the subagent tool; otherwise contact the top-level session it belongs to.",
      )
      expect(InterlinkText.refusal.subagentSender).toBe(
        "Interlink connects top-level sessions. This session is a subagent: report to your parent session, which can contact peers.",
      )
      expect(InterlinkText.label({ kind: "message", from: "a:b@c:d", child: true, at: 0 })).toMatch(
        /^\[Interlink message · from a:b@c:d · your subagent · /,
      )
      expect(InterlinkText.label({ kind: "message", from: "a:b@c:d", at: 0 })).not.toContain("your subagent")
      expect(InterlinkText.parent.description).toBe(
        [
          "Interlink for a subagent that may delegate: send a message to your parent, the session that started you.",
          "",
          "The call does not wait for your parent to read or answer the message. The message enters your parent's work between its model steps; if your parent is in a synchronous call to you, it can read the message only after you return. A reply, if your parent sends one, arrives in this session as a follow-up.",
          "",
          "It sends messages only: your answer to your parent is still your final response.",
        ].join("\n"),
      )
    }),
  )
})

const configReload = (scoped: Party["scoped"]) =>
  Config.Service.use((config) => {
    if (!config.integration) return Effect.die("native integration reload is absent")
    const id = Integration.ID.make("parent-test-reload")
    return config.integration(
      id,
      new ConfigIntegration.Document({
        type: "document",
        integrationID: id,
        connection: { type: "env", name: "PARENT_TEST_NO_CREDENTIALS" },
        info: new Info({}),
      }),
    )
  }).pipe(Effect.provide(scoped))
