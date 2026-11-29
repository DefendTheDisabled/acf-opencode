// Ported from the late-seam audit's second fix confirmation, Appendix I (Associate-GPT, opencode-pr af031ca3; source
// SHA-256 1290da516c1671418b1b63775f94bcba574fc945d0808924169cf099f05b7498), CP-ocp-103 2.1 (LC-M03). Real native
// reloads, permission services and plugin activation; only the harness execution fake and I5's explicit catalog-port
// fault. Deliberate changes: the diagnostic logs are removed, and I3/I4 also assert the wakes. At fa57dcd0c8, I3
// message-off, I3 task-off and I4 sender-off failed (LC-M03). v0.10.18: the maintainer chose option 3 on 2026-11-09, so the switch
// governs availability as OpenCode's own configuration switches do, and a send already under way when it changes may
// finish. The off cases of I1, I3 and I4 therefore assert that convention (the send completes; its row, input and wake
// exist), not a refusal; I2's and I5's assertions are unchanged.
import { beforeEach, expect } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber } from "effect"
import { Info } from "@opencode/schema/config"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { InterlinkSql } from "@opencode/core/acf/interlink/tables"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigIntegration } from "@opencode/core/config/integration"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import {
  asked,
  call,
  configuration,
  enabled,
  execution,
  location,
  metadata,
  party,
  pendingAsks,
  ref,
  reply,
  text,
  withDir,
  type Party,
} from "./harness"

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
})

const setting = (ask = false, pair = 100, external = "allow") => ({
  ...configuration,
  experimental: { interlink: { enabled: true, pair_limit: pair } },
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [
        { action: "interlink", resource: "*", effect: ask ? "ask" : "allow" },
        { action: "external_directory", resource: "*", effect: external },
      ],
    },
  },
})

const wait = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      if (yield* check) return
      yield* Effect.sleep("5 millis")
    }
    return yield* Effect.die("native reload fence did not complete")
  })

const names = (a: Party) =>
  a.registry.snapshot([]).pipe(Effect.map((value) => value.definitions.map((item) => item.name)))

const revision = { value: 0 }
const reload = (a: Party, directory: string, settings: ReturnType<typeof setting>, on: boolean) =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory, "opencode.json"),
        JSON.stringify({
          ...settings,
          experimental: { ...settings.experimental, interlink: { ...settings.experimental.interlink, enabled: on } },
        }),
      ),
    )
    yield* Config.Service.use((config) => {
      if (!config.integration) return Effect.die("native integration reload absent")
      // Config.integration skips an identical document; a distinct empty layer forces EACH real reload.
      const id = Integration.ID.make(`audit-reload-confirm-${++revision.value}`)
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

const rows = Effect.gen(function* () {
  const database = yield* Database.Service
  if (!(yield* InterlinkSql.exists(database.db))) return []
  return yield* database.db.select().from(InterlinkSql.InterlinkTable).all().pipe(Effect.orDie)
})
const counted = rows.pipe(
  Effect.map((value) => value.filter((row) => row.kind === "message" || row.kind === "task").length),
)
const inbox = (id: Session.ID) =>
  Session.Service.use((sessions) => sessions.inbox(id)).pipe(
    Effect.map((value) =>
      value.flatMap((item) => (item.type === "user" || item.type === "synthetic" ? [item.payload.text] : [])),
    ),
  )
const sessionCount = Session.Service.use((sessions) => sessions.list({ limit: 100 })).pipe(
  Effect.map((value) => value.data.length),
)

for (const route of ["message", "followup", "converted-return"] as const)
  for (const off of [false, true])
    enabled.live(
      `I1 recipient reload during reset ask: ${route}, ${off ? "off, completes (convention)" : "on control"}`,
      () =>
        withDir((aDir) =>
          withDir((bDir) =>
            Effect.gen(function* () {
              const settings = setting(false, 1)
              const a = yield* party(yield* location(aDir, settings), "principal")
              const b = yield* party(yield* location(bDir, settings), "principal")
              const seed = yield* call(a, "interlink", {
                kind: route === "message" ? "message" : "task",
                sessionID: b.session.id,
                prompt: "I1 seed",
              })
              expect(seed.status).toBe("completed")
              const task = metadata(seed).id
              if (route === "converted-return")
                expect(
                  (yield* call(b, "interlink", { kind: "return", task, prompt: "I1 original answer" })).status,
                ).toBe("completed")
              const sender = route === "converted-return" ? b : a
              const recipient = route === "converted-return" ? a : b
              const directory = route === "converted-return" ? aDir : bDir
              const before = yield* counted
              const sending = yield* call(
                sender,
                "interlink",
                route === "message"
                  ? { sessionID: recipient.session.id, prompt: "I1 candidate" }
                  : { kind: route === "followup" ? "message" : "return", task, prompt: "I1 candidate" },
              ).pipe(Effect.forkChild)
              const request = yield* asked(sender.scoped, "interlink_reset")
              expect(yield* pendingAsks(recipient.scoped)).toEqual([])
              yield* reload(recipient, directory, settings, !off)
              yield* reply(sender.scoped, request.id, "once")
              const result = yield* Fiber.join(sending)
              expect(result.status).toBe("completed")
              expect(yield* counted).toBe(before + 1)
              expect((yield* inbox(recipient.session.id)).some((value) => value.includes("I1 candidate"))).toBe(true)
            }),
          ),
        ),
    )

for (const side of ["sender", "recipient"] as const)
  for (const reset of [false, true])
    enabled.live(`I2 two reloads off then on during ${reset ? "reset" : "permission"} ask: ${side}`, () =>
      withDir((aDir) =>
        withDir((bDir) =>
          Effect.gen(function* () {
            const settings = setting(!reset, reset ? 1 : 100)
            const a = yield* party(yield* location(aDir, settings), "principal")
            const b = yield* party(yield* location(bDir, setting()), "principal")
            if (reset)
              expect((yield* call(a, "interlink", { sessionID: b.session.id, prompt: "I2 seed" })).status).toBe(
                "completed",
              )
            const sending = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "I2 final on" }).pipe(
              Effect.forkChild,
            )
            const request = yield* asked(a.scoped, reset ? "interlink_reset" : "interlink")
            const changed = side === "sender" ? a : b
            const directory = side === "sender" ? aDir : bDir
            const original = side === "sender" ? settings : setting()
            const defaults = Agent.Service.use((agents) => agents.get(Agent.ID.make("plain"))).pipe(
              Effect.provide(changed.scoped),
              Effect.map(
                (agent) =>
                  (agent?.permissions ?? []).filter(
                    (rule) =>
                      (rule.action === "interlink" && rule.effect === "deny") ||
                      (rule.action === "interlink_reset" && rule.effect === "ask"),
                  ).length,
              ),
            )
            yield* reload(changed, directory, original, false)
            yield* wait(defaults.pipe(Effect.map((value) => value === 0)))
            expect((yield* pendingAsks(a.scoped)).some((item) => item.id === request.id)).toBe(true)
            yield* reload(changed, directory, original, true)
            yield* wait(defaults.pipe(Effect.map((value) => value === 2)))
            expect(yield* defaults).toBe(2)
            yield* reply(a.scoped, request.id, "once")
            expect((yield* Fiber.join(sending)).status).toBe("completed")
            expect((yield* inbox(b.session.id)).some((value) => value.includes("I2 final on"))).toBe(true)
          }),
        ),
      ),
    )

// Same real cold-plugin activation path as permissions.test.ts N-1, not an inserted wait in Interlink.
for (const kind of ["message", "task"] as const)
  for (const off of [false, true])
    enabled.live(
      `I3 no ask, sender reload during foreign activation: ${kind}, ${off ? "off, completes (convention)" : "on control"}`,
      () =>
        withDir((aDir) =>
          withDir((bDir) =>
            Effect.gen(function* () {
              const release = yield* Deferred.make<void>()
              const entered = yield* Deferred.make<void>()
              const sdk = yield* SdkPlugins.Service
              yield* sdk.register({
                id: "audit.real-cold-activation",
                effect: (host) =>
                  host.location.directory.includes(bDir.split(/[\\/]/).at(-1)!)
                    ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
                    : Effect.void,
              })
              const settings = setting()
              const a = yield* party(yield* location(aDir, settings), "principal")
              const sessions = yield* Session.Service
              const b = yield* sessions.create({
                location: yield* location(bDir, settings),
                agent: Agent.ID.make("principal"),
                model: ref("test/parent"),
              })
              yield* Effect.gen(function* () {
                const service = yield* AcfInterlink.Service
                expect(yield* service.live(b)).toBe(false)
                expect(yield* Deferred.isDone(entered)).toBe(false)
                const sending = yield* call(a, "interlink", {
                  kind,
                  sessionID: b.id,
                  prompt: "I3 after cold activation",
                }).pipe(Effect.forkChild)
                yield* Deferred.await(entered)
                expect(yield* pendingAsks(a.scoped)).toEqual([])
                expect(yield* counted).toBe(0)
                expect(yield* inbox(b.id)).toEqual([])
                yield* reload(a, aDir, settings, !off)
                yield* Deferred.succeed(release, undefined)
                const result = yield* Fiber.join(sending)
                expect(yield* service.on(a.session)).toBe(!off)
                expect(yield* service.on(b)).toBe(true)
                expect(yield* pendingAsks(a.scoped)).toEqual([])
                expect(result.status).toBe("completed")
                expect(yield* counted).toBe(1)
                expect((yield* inbox(b.id)).some((value) => value.includes("I3 after cold activation"))).toBe(true)
                expect(execution.wakes.includes(b.id)).toBe(true)
              }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
            }),
          ),
        ),
    )

for (const off of [false, true])
  enabled.live(
    `I4 native external-directory ask after entry: ${off ? "sender off, completes (convention)" : "on control"}`,
    () =>
      withDir((aDir) =>
        withDir((bDir) =>
          Effect.gen(function* () {
            const settings = setting(false, 100, "ask")
            const a = yield* party(yield* location(aDir, settings), "principal")
            yield* party(yield* location(bDir), "principal")
            const before = yield* sessionCount
            const sending = yield* call(a, "interlink", {
              kind: "task",
              target_project: bDir,
              agent: "principal",
              prompt: "I4 after external directory answer",
            }).pipe(Effect.forkChild)
            const request = yield* asked(a.scoped, "external_directory")
            expect(request.resources.some((value) => value.includes(bDir.split(/[\\/]/).at(-1)!))).toBe(true)
            expect(yield* counted).toBe(0)
            expect(yield* sessionCount).toBe(before)
            yield* reload(a, aDir, settings, !off)
            yield* reply(a.scoped, request.id, "once")
            const result = yield* Fiber.join(sending)
            const service = yield* AcfInterlink.Service
            expect(yield* service.on(a.session)).toBe(!off)
            expect(yield* pendingAsks(a.scoped)).toEqual([])
            expect(result.status).toBe("completed")
            expect(yield* counted).toBe(1)
            expect(yield* sessionCount).toBe(before + 1)
            expect(execution.wakes.length).toBe(1)
          }),
        ),
      ),
  )

for (const fault of ["none", "refused", "unavailable"] as const)
  enabled.live(`I5 catalog port after ask: ${fault}`, () =>
    withDir((aDir) =>
      withDir((bDir) =>
        Effect.gen(function* () {
          const a = yield* party(yield* location(aDir, setting(true)), "principal")
          yield* party(yield* location(bDir), "principal")
          const before = yield* sessionCount
          const service = yield* AcfInterlink.Service
          const original = service.catalog
          const sending = yield* call(a, "interlink", {
            kind: "task",
            target_project: bDir,
            agent: "principal",
            prompt: "I5 post-ask catalog",
          }).pipe(Effect.forkChild)
          const request = yield* asked(a.scoped, "interlink")
          const seen = { count: 0 }
          const replacement: typeof original = (...args) => {
            seen.count++
            if (fault === "refused")
              return Effect.fail(new AcfInterlink.Refused({ message: "audit post-ask catalog failed" }))
            return original(...args).pipe(
              Effect.map((value) =>
                fault === "unavailable"
                  ? {
                      ...value,
                      read: { state: "unavailable" as const, reason: "catalog-unavailable" as const },
                      selection: undefined,
                    }
                  : value,
              ),
            )
          }
          yield* Effect.gen(function* () {
            Object.assign(service, { catalog: replacement })
            yield* reply(a.scoped, request.id, "once")
            const result = yield* Fiber.join(sending)
            expect(seen.count).toBe(1)
            expect(result.status).toBe(fault === "none" ? "completed" : "error")
            expect(yield* counted).toBe(fault === "none" ? 1 : 0)
            expect(yield* sessionCount).toBe(before + (fault === "none" ? 1 : 0))
            expect(yield* pendingAsks(a.scoped)).toEqual([])
            if (fault !== "none") expect(text(result)).toContain(fault === "refused" ? "catalog failed" : "changed")
          }).pipe(Effect.ensuring(Effect.sync(() => Object.assign(service, { catalog: original }))))
        }),
      ),
    ),
  )
