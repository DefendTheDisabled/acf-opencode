// Ported from the late-seam audit's third confirmation, Appendix L (Associate-GPT, opencode-pr 55944f26; source SHA-256
// 494db9d34b4238474ef07fd44df0a7bbb4be9336b894336eaf1f205fdd12f1cf), CP-ocp-103 2.1. Real builtin graph, tools,
// Location map and Config; only a real configuration-file read is held. The audit wrote J1, J3 and J5 to expect a
// refusal when the sender's switch turns off during the send (LC-M04). The maintainer chose option 3 on 2026-11-09: the switch
// governs availability, as OpenCode's own configuration switches do, and a send already under way when it changes
// may finish. So those cases now assert that convention (the send completes), and are named so; their on controls,
// J2 and J4 are unchanged. J5's send from a tool snapshot taken before the reload is not under way: as Schedule
// rechecks its flag on each call, it reads the sender's switch at entry and is refused (v0.10.19). Deliberate changes: the diagnostic logs are removed; J3 no longer asserts zero rows at the
// held read, because without a commit-point switch read the target is rebuilt while the start's row is written
// first (2.4), and the row's existence is not what that schedule now decides.
import { beforeEach, expect } from "bun:test"
import path from "node:path"
import { Context, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { Info } from "@opencode/schema/config"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { InterlinkText } from "@opencode/core/acf/interlink/text"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigIntegration } from "@opencode/core/config/integration"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Integration } from "@opencode/core/integration"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Project } from "@opencode/core/project"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { tempGlobalLayer } from "../../fixture/global"
import { offlineModels } from "../../fixture/models"
import { testEffect } from "../../lib/effect"
import {
  call,
  configuration,
  execution,
  location,
  metadata,
  party,
  pendingAsks,
  ref,
  step,
  withDir,
  type Party,
} from "./harness"

// The standing harness graph, with FSUtil also exposed at the root so this test can wrap the shared native I/O port.
// Both graphs use the real Config and Location map, with no wait inserted into Interlink itself.
const executor = makeGlobalNode({
  service: SessionExecution.Service,
  deps: [],
  layer: Layer.succeed(
    SessionExecution.Service,
    SessionExecution.Service.of({
      active: Effect.sync(() => new Set([...execution.running].map((id) => Session.ID.make(id)))),
      isActive: (id) => Effect.sync(() => execution.running.has(id)),
      isStopping: () => Effect.succeed(false),
      closing: () => Effect.succeed(Effect.void),
      resume: () => Effect.void,
      wake: (id) =>
        Effect.sync(() => {
          execution.wakes.push(id)
        }),
      interrupt: () => Effect.succeed(false),
      awaitIdle: () => Effect.void,
    }),
  ),
})
const graph = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  KV.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  SdkPlugins.node,
  Project.node,
  SubagentJob.node,
  AcfInterlink.node,
  FSUtil.node,
])
const bindings = [
  SessionExecution.node.replace(executor),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
  AcfInterlink.node.replace(AcfInterlink.configured({ enabled: true })),
] satisfies LayerNode.Replacements
const checked = testEffect(AppNodeBuilder.build(graph, bindings))

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})
const setting = {
  ...configuration,
  experimental: { interlink: { enabled: true, pair_limit: 100 } },
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [
        { action: "interlink", resource: "*", effect: "allow" },
        { action: "external_directory", resource: "*", effect: "allow" },
      ],
    },
  },
}
const revision = { value: 0 }
const names = (a: Party) =>
  a.registry.snapshot().pipe(Effect.map((value) => value.definitions.map((item) => item.name)))
const wait = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (yield* check) return
      yield* Effect.sleep("5 millis")
    }
    return yield* Effect.die("native configuration fence did not complete")
  })
const reload = (a: Party, directory: string, on: boolean) =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory, "opencode.json"),
        JSON.stringify({ ...setting, experimental: { interlink: { ...setting.experimental.interlink, enabled: on } } }),
      ),
    )
    yield* Config.Service.use((config) => {
      if (!config.integration) return Effect.die("native integration unavailable")
      const id = Integration.ID.make(`audit-commit-${++revision.value}`)
      return config.integration(
        id,
        new ConfigIntegration.Document({
          type: "document",
          integrationID: id,
          connection: { type: "env", name: "AUDIT_NO_CREDENTIALS" },
          info: new Info({}),
        }),
      )
    }).pipe(Effect.provide(a.scoped))
    const service = yield* AcfInterlink.Service
    expect(yield* service.on(a.session)).toBe(on)
    yield* wait(names(a).pipe(Effect.map((value) => value.includes("interlink") === on)))
  })
const counted = Database.Service.use((database) =>
  Effect.gen(function* () {
    if (!(yield* InterlinkSql.exists(database.db))) return 0
    const rows = yield* database.db.select().from(InterlinkSql.InterlinkTable).all().pipe(Effect.orDie)
    return rows.filter((row) => row.kind === "task" || row.kind === "message").length
  }),
)
const inbox = (id: Session.ID) =>
  Session.Service.use((sessions) => sessions.inbox(id)).pipe(
    Effect.map((items) =>
      items.flatMap((item) => (item.type === "user" || item.type === "synthetic" ? [item.payload.text] : [])),
    ),
  )
const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()

for (const route of ["followup", "converted-return"] as const)
  for (const off of [false, true])
    checked.live(
      `J1 cold counted ${route}: ${off ? "sender off during config I/O, completes (convention)" : "on control"}`,
      () =>
        withDir((aDir) =>
          withDir((bDir) =>
            Effect.gen(function* () {
              const a = yield* party(yield* location(aDir, setting), "principal")
              const b = yield* party(yield* location(bDir, setting), "principal")
              const seed = yield* call(a, "interlink", {
                kind: "task",
                sessionID: b.session.id,
                prompt: "J1 accepted seed",
              })
              expect(seed.status).toBe("completed")
              const task = metadata(seed).id
              if (route === "converted-return")
                expect(
                  (yield* call(b, "interlink", { kind: "return", task, prompt: "J1 first closing return" })).status,
                ).toBe("completed")
              const sender = route === "followup" ? a : b
              const recipient = route === "followup" ? b : a
              const senderDir = route === "followup" ? aDir : bDir
              const recipientDir = route === "followup" ? bDir : aDir
              const service = yield* AcfInterlink.Service
              const locations = yield* LocationServiceMap.Service
              yield* locations.invalidate(LocationServiceMap.canonical(recipient.session.location))
              expect(yield* service.live(recipient.session)).toBe(false)
              const fs = yield* FSUtil.Service.pipe(Effect.provide(sender.scoped))
              const original = fs.readFileString
              const entered = yield* Deferred.make<void>()
              const release = yield* Deferred.make<void>()
              const seen = { count: 0 }
              const replacement: typeof original = (...args) =>
                original(...args).pipe(
                  Effect.tap(() => {
                    if (!same(args[0], path.join(recipientDir, "opencode.json"))) return Effect.void
                    seen.count++
                    return seen.count === 1
                      ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
                      : Effect.void
                  }),
                )
              yield* Effect.gen(function* () {
                Object.assign(fs, { readFileString: replacement })
                const before = yield* counted
                execution.wakes.length = 0
                const sending = yield* call(sender, "interlink", {
                  kind: route === "followup" ? "message" : "return",
                  task,
                  prompt: "J1 candidate",
                }).pipe(Effect.forkChild)
                yield* Deferred.await(entered)
                expect(yield* service.live(recipient.session)).toBe(true)
                expect(yield* counted).toBe(before)
                expect((yield* inbox(recipient.session.id)).some((value) => value.includes("J1 candidate"))).toBe(false)
                expect(yield* pendingAsks(sender.scoped)).toEqual([])
                expect(yield* SessionInbox.serialized(recipient.session.id, Effect.succeed("gate free"))).toBe(
                  "gate free",
                )
                yield* reload(sender, senderDir, !off)
                expect(yield* service.on(sender.session)).toBe(!off)
                yield* Deferred.succeed(release, undefined)
                const result = yield* Fiber.join(sending)
                expect(seen.count).toBeGreaterThan(0)
                expect(result.status).toBe("completed")
                expect(yield* counted).toBe(before + 1)
                expect((yield* inbox(recipient.session.id)).some((value) => value.includes("J1 candidate"))).toBe(true)
                expect(execution.wakes.includes(recipient.session.id)).toBe(true)
              }).pipe(
                Effect.ensuring(
                  Deferred.succeed(release, undefined).pipe(
                    Effect.andThen(Effect.sync(() => Object.assign(fs, { readFileString: original }))),
                  ),
                ),
              )
            }),
          ),
        ),
    )

for (const route of ["followup", "converted-return"] as const)
  checked.live(`J2 already loaded ${route} reads no configuration file`, () =>
    withDir((aDir) =>
      withDir((bDir) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(aDir, setting), "principal")
          const b = yield* party(yield* location(bDir, setting), "principal")
          const seed = yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "J2 seed" })
          const task = metadata(seed).id
          if (route === "converted-return")
            expect((yield* call(b, "interlink", { kind: "return", task, prompt: "J2 first answer" })).status).toBe(
              "completed",
            )
          const sender = route === "followup" ? a : b
          const recipient = route === "followup" ? b : a
          const recipientDir = route === "followup" ? bDir : aDir
          const service = yield* AcfInterlink.Service
          expect(yield* service.live(recipient.session)).toBe(true)
          const fs = yield* FSUtil.Service.pipe(Effect.provide(sender.scoped))
          const original = fs.readFileString
          const seen = { count: 0 }
          const replacement: typeof original = (...args) =>
            original(...args).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (same(args[0], path.join(recipientDir, "opencode.json"))) seen.count++
                }),
              ),
            )
          yield* Effect.gen(function* () {
            Object.assign(fs, { readFileString: replacement })
            expect(
              (yield* call(sender, "interlink", {
                kind: route === "followup" ? "message" : "return",
                task,
                prompt: "J2 warm",
              })).status,
            ).toBe("completed")
            expect(seen.count).toBe(0)
          }).pipe(Effect.ensuring(Effect.sync(() => Object.assign(fs, { readFileString: original }))))
        }),
      ),
    ),
  )

// Carry the first task's prompt context into its Location build, without tagging earlier catalog work.
const replacementPromptRead = Context.Reference<boolean>("test/interlink/J3/replacementPromptRead", {
  defaultValue: () => false,
})

for (const off of [false, true])
  checked.live(
    `J3 start target released during real activation: ${off ? "sender off during rebuild, completes (convention)" : "on control"}`,
    () =>
      withDir((aDir) =>
        withDir((bDir) =>
          Effect.gen(function* () {
            const activation = yield* Deferred.make<void>()
            const activated = yield* Deferred.make<void>()
            const io = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const state = { activations: 0, armed: false, reads: 0 }
            yield* SdkPlugins.Service.use((sdk) =>
              sdk.register({
                id: "audit.start-cold-commit",
                effect: (host) => {
                  if (!same(host.location.directory, bDir)) return Effect.void
                  return Effect.suspend(() => {
                    state.activations++
                    return state.activations === 1
                      ? Deferred.succeed(activated, undefined).pipe(Effect.andThen(Deferred.await(activation)))
                      : Effect.void
                  })
                },
              }),
            )
            const a = yield* party(yield* location(aDir, setting), "principal")
            const sessions = yield* Session.Service
            const b = yield* sessions.create({
              location: yield* location(bDir, setting),
              agent: Agent.ID.make("principal"),
              model: ref("test/parent"),
            })
            const service = yield* AcfInterlink.Service
            const locations = yield* LocationServiceMap.Service
            const before = (yield* sessions.list({ limit: 100 })).data.length
            const fs = yield* FSUtil.Service
            const original = fs.readFileString
            const prompt = sessions.prompt
            const markPrompt: typeof prompt = (...args) =>
              prompt(...args).pipe(Effect.provideService(replacementPromptRead, true))
            const replacement: typeof original = (...args) =>
              original(...args).pipe(
                Effect.tap(() => {
                  if (!state.armed || !same(args[0], path.join(bDir, "opencode.json"))) return Effect.void
                  return Effect.gen(function* () {
                    // A detached catalog's rescans still run. Only the first task's boot can release this latch.
                    // Do not filter on liveness: that is what the test is about to assert.
                    if (!(yield* replacementPromptRead) || state.reads++ !== 0) return
                    yield* Deferred.succeed(io, undefined)
                    yield* Deferred.await(release)
                  })
                }),
              )
            yield* Effect.gen(function* () {
              Object.assign(fs, { readFileString: replacement })
              Object.assign(sessions, { prompt: markPrompt })
              const sending = yield* call(a, "interlink", {
                kind: "task",
                target_project: bDir,
                agent: "principal",
                prompt: "J3 new start",
              }).pipe(Effect.forkChild)
              yield* Deferred.await(activated)
              expect(yield* counted).toBe(0)
              yield* locations.invalidate(LocationServiceMap.canonical(b.location))
              expect(yield* service.live(b)).toBe(false)
              state.armed = true
              yield* Deferred.succeed(activation, undefined)
              const phase = yield* Effect.race(
                Deferred.await(io).pipe(Effect.as("io")),
                Fiber.await(sending).pipe(Effect.as("settled")),
              )
              if (phase === "io") {
                expect(yield* service.live(b)).toBe(true)
                yield* reload(a, aDir, !off)
                yield* Deferred.succeed(release, undefined)
              }
              const result = yield* Fiber.join(sending)
              const recipient = result.status === "completed" ? metadata(result).recipient : undefined
              const input =
                recipient === undefined
                  ? false
                  : (yield* inbox(Session.ID.make(recipient))).some((value) => value.includes("J3 new start"))
              // Teardown may legitimately refuse its old catalog; if the start goes on, it completes either way.
              const settled = phase === "settled"
              expect(phase).toBe("io")
              expect(result.status).toBe(settled ? "error" : "completed")
              expect(yield* counted).toBe(settled ? 0 : 1)
              expect((yield* sessions.list({ limit: 100 })).data.length).toBe(before + (settled ? 0 : 1))
              expect(input).toBe(!settled)
              expect(execution.wakes.length).toBe(settled ? 0 : 1)
            }).pipe(
              Effect.ensuring(
                Deferred.succeed(activation, undefined).pipe(
                  Effect.andThen(Deferred.succeed(release, undefined)),
                  Effect.andThen(
                    Effect.sync(() => {
                      Object.assign(fs, { readFileString: original })
                      Object.assign(sessions, { prompt })
                    }),
                  ),
                ),
              ),
            )
          }),
        ),
      ),
  )

for (const stage of ["ordering", "inbox"] as const)
  for (const off of [false, true])
    checked.live(
      `J4 ${stage === "ordering" ? "disclosed ordering interval" : "already committed inbox finisher"}: ${off ? "sender off" : "on control"}`,
      () =>
        withDir((aDir) =>
          withDir((bDir) =>
            Effect.gen(function* () {
              const a = yield* party(yield* location(aDir, setting), "principal")
              const b = yield* party(yield* location(bDir, setting), "principal")
              const service = yield* AcfInterlink.Service
              const subagents = yield* SubagentJob.Service
              const held = yield* Deferred.make<void>()
              const release = yield* Deferred.make<void>()
              const queued = yield* Deferred.make<void>()
              // Pure observation at the actual native lock boundary; no new wait is added to Interlink's transition.
              yield* service.order({
                withLock: (effect) =>
                  Deferred.succeed(queued, undefined).pipe(Effect.andThen(subagents.withDeliveryLock(effect))),
                stopped: subagents.stopped,
              })
              const body = Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)))
              const blocker = yield* (
                stage === "ordering" ? subagents.withDeliveryLock(body) : SessionInbox.serialized(b.session.id, body)
              ).pipe(Effect.forkChild)
              yield* Effect.gen(function* () {
                yield* Deferred.await(held)
                const sending = yield* call(a, "interlink", {
                  sessionID: b.session.id,
                  prompt: "J4 committed work",
                }).pipe(Effect.forkChild)
                yield* Deferred.await(queued)
                if (stage === "inbox") yield* wait(counted.pipe(Effect.map((value) => value === 1)))
                expect(yield* counted).toBe(stage === "ordering" ? 0 : 1)
                expect((yield* inbox(b.session.id)).some((value) => value.includes("J4 committed work"))).toBe(false)
                yield* reload(a, aDir, !off)
                yield* Deferred.succeed(release, undefined)
                yield* Fiber.join(blocker)
                const result = yield* Fiber.join(sending)
                expect(result.status).toBe("completed")
                expect(yield* counted).toBe(1)
                expect((yield* inbox(b.session.id)).some((value) => value.includes("J4 committed work"))).toBe(true)
                expect(execution.wakes.includes(b.session.id)).toBe(true)
              }).pipe(
                Effect.ensuring(
                  Deferred.succeed(release, undefined).pipe(
                    Effect.andThen(service.order({ withLock: subagents.withDeliveryLock, stopped: subagents.stopped })),
                  ),
                ),
              )
            }),
          ),
        ),
    )

for (const off of [false, true])
  checked.live(
    `J5 first closing return, captured cancel and a send from the old snapshot: ${off ? "caller off, the closing return and the cancel complete, the send is refused at entry" : "on control"}`,
    () =>
      withDir((aDir) =>
        withDir((bDir) =>
          Effect.gen(function* () {
            const a = yield* party(yield* location(aDir, setting), "principal")
            const b = yield* party(yield* location(bDir, setting), "principal")
            const first = metadata(
              yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "J5 return task" }),
            ).id
            const second = metadata(
              yield* call(a, "interlink", { kind: "task", sessionID: b.session.id, prompt: "J5 cancel task" }),
            ).id
            const snapshot = yield* a.registry.snapshot()
            yield* reload(a, aDir, !off)
            const returned = yield* call(b, "interlink", { kind: "return", task: first, prompt: "J5 closing answer" })
            expect(returned.status).toBe("completed")
            expect((yield* inbox(a.session.id)).some((value) => value.includes("J5 closing answer"))).toBe(true)
            yield* snapshot.execute({
              sessionID: a.session.id,
              agent: Agent.ID.make(a.agent),
              messageID: yield* step(a.session.id, a.agent),
              call: { type: "tool-call", id: "J5-cancel", name: "interlink", input: { cancel: second } },
            })
            const service = yield* AcfInterlink.Service
            expect((yield* service.row(SessionMessage.ID.make(second)))?.state).toBe("cancelled")
            expect((yield* inbox(b.session.id)).some((value) => value.includes("J5 cancel task"))).toBe(false)
            expect(yield* counted).toBe(2)
            const fresh = yield* snapshot
              .execute({
                sessionID: a.session.id,
                agent: Agent.ID.make(a.agent),
                messageID: yield* step(a.session.id, a.agent),
                call: {
                  type: "tool-call",
                  id: "J5-new-send",
                  name: "interlink",
                  input: { sessionID: b.session.id, prompt: "J5 new counted message" },
                },
              })
              .pipe(Effect.exit)
            // v0.10.19: a send from a tool snapshot taken before the reload reads the sender's switch at entry, as
            // Schedule rechecks its flag on each call (`tool/plugin/schedule.ts:57-64`), so it is refused while off.
            expect(Exit.isSuccess(fresh)).toBe(!off)
            if (off && Exit.isFailure(fresh)) expect(String(fresh.cause)).toContain(InterlinkText.refusal.senderOff)
            expect(yield* counted).toBe(off ? 2 : 3)
            // The tools themselves follow the reload: the session's next request has none while the switch is off.
            expect((yield* names(a)).includes("interlink")).toBe(!off)
          }),
        ),
      ),
  )
