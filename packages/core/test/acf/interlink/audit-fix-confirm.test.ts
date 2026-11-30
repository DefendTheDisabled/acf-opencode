// CP-ocp-103 late-seam fix confirmation (Associate-GPT), Appendix F, ported from relay-files/multi-caller-interlink-v2/
// 2026-11-08T23-14_audit_cp-103-late-seams-code-gpt.md (SHA-256 b5fbfdbc9735dd0e9c1d6bed83ad891875e0820561f7c6ad7cccbd7d4f1f7a1f).
// Deliberate changes: F1's reset case keeps its seed message, sent while both switches were on, so after the fix its
// recipient holds only the seed; F5 asserts that the recovery fiber keeps native recovery's own exit (v0.10.16), where
// the audit recorded the exit v0.10.15 consumed; the diagnostic logs removed.
// Independent user0659 probes at ff17ee28b7. Real config/permission/bus/plugin/tool paths; only execution is the
// existing harness fake. No provider, application entrypoint, production state or product test export.
import { beforeEach, expect, test } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Exit, Fiber, Option, Scope } from "effect"
import ts from "typescript"
import { Info } from "@opencode/schema/config"
import type { Event } from "@opencode/schema/event"
import { Config } from "@opencode/core/config"
import { ConfigIntegration } from "@opencode/core/config/integration"
import { Integration } from "@opencode/core/integration"
import { AcfInterlink } from "@opencode/core/acf/interlink/service"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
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
  reply,
  withDir,
} from "./harness"

beforeEach(() => {
  execution.running.clear()
  execution.wakes.length = 0
  execution.interrupts.length = 0
  execution.hold = undefined
})
const asking = {
  ...configuration,
  experimental: { interlink: { enabled: true } },
  agents: {
    ...configuration.agents,
    principal: {
      ...configuration.agents.principal,
      permissions: [
        { action: "interlink", resource: "*", effect: "ask" },
        { action: "external_directory", resource: "*", effect: "allow" },
      ],
    },
  },
}
const write = (dir: string, value: unknown) =>
  Effect.promise(() => Bun.write(path.join(dir, "opencode.json"), JSON.stringify(value)))
const layerReload = (where: Session.Info["location"]) =>
  LocationServiceMap.Service.use((locations) => locations.invalidate(LocationServiceMap.canonical(where)))
// The real Config.integration invokes the SAME private reload used by filesystem changes (config.ts:498,533,616).
// The extra document is empty; the actual changed flag is read from the real project file, not a Config test layer.
const configReload = (scoped: Effect.Success<ReturnType<typeof party>>["scoped"]) =>
  Config.Service.use((config) => {
    if (!config.integration) return Effect.die("native integration reload is absent")
    const id = Integration.ID.make("audit-reload")
    return config.integration(
      id,
      new ConfigIntegration.Document({
        type: "document",
        integrationID: id,
        connection: { type: "env", name: "AUDIT_NO_CREDENTIALS" },
        info: new Info({}),
      }),
    )
  }).pipe(Effect.provide(scoped))
const permissionOf = (scoped: Effect.Success<ReturnType<typeof party>>["scoped"]) =>
  Permission.Service.pipe(Effect.provide(scoped))
const texts = (items: ReadonlyArray<{ type: string; payload?: unknown }>) =>
  items.flatMap((item) =>
    item.type === "user" || item.type === "synthetic" ? [(item.payload as { text: string }).text] : [],
  )
// v0.10.18 (maintainer, 2026-11-09, option 3): the switch governs whether Interlink is available, as OpenCode's own
// configuration switches do. A send already under way when a reload turns it off may finish, so the "off" cases below
// assert that convention (the send completes and is delivered), not a refusal. The native facts they rest on (the
// reload changes the switch without disposing the permission service; a claimed reply outlives a teardown) still hold.

for (const kind of ["message", "start", "reset"] as const)
  for (const change of [false, true])
    enabled.live(
      `F1 native Config.reload during ${kind} ask: ${change ? "sender off, the waiting send completes (convention)" : "unchanged control"}`,
      () =>
        withDir((aDir) =>
          withDir((bDir) =>
            Effect.gen(function* () {
              const settings =
                kind === "reset"
                  ? {
                      ...asking,
                      experimental: { interlink: { enabled: true, pair_limit: 1 } },
                      agents: {
                        ...asking.agents,
                        principal: {
                          ...asking.agents.principal,
                          permissions: [
                            { action: "interlink", resource: "*", effect: "allow" },
                            { action: "external_directory", resource: "*", effect: "allow" },
                          ],
                        },
                      },
                    }
                  : asking
              const a = yield* party(yield* location(aDir, settings), "principal")
              const b = yield* party(yield* location(bDir), "principal")
              const permissions = yield* permissionOf(a.scoped)
              if (kind === "reset")
                expect((yield* call(a, "interlink", { sessionID: b.session.id, prompt: "pair seed" })).status).toBe(
                  "completed",
                )
              const input =
                kind === "start"
                  ? { kind: "task", target_project: bDir, agent: "principal", prompt: "after native config reload" }
                  : { kind: "message", sessionID: b.session.id, prompt: "after native config reload" }
              const sending = yield* call(a, "interlink", input).pipe(Effect.forkChild)
              const request = yield* asked(a.scoped, kind === "reset" ? "interlink_reset" : "interlink")
              expect(yield* pendingAsks(b.scoped)).toEqual([])
              yield* write(aDir, {
                ...settings,
                experimental: { interlink: { ...settings.experimental.interlink, enabled: !change } },
              })
              yield* configReload(a.scoped)
              const service = yield* AcfInterlink.Service
              expect(yield* service.on(a.session)).toBe(!change)
              expect(yield* service.on(b.session)).toBe(true)
              expect(yield* permissionOf(a.scoped)).toBe(permissions)
              expect((yield* pendingAsks(a.scoped)).some((item) => item.id === request.id)).toBe(true)
              yield* reply(a.scoped, request.id, "once")
              const result = yield* Fiber.join(sending)
              const recipient = result.status === "completed" ? metadata(result).recipient : b.session.id
              const inbox = yield* Session.Service.use((sessions) => sessions.inbox(Session.ID.make(recipient)))
              expect(result.status).toBe("completed")
              expect(texts(inbox).some((text) => text.includes("after native config reload"))).toBe(true)
              if (kind === "reset") expect(inbox).toHaveLength(2)
            }),
          ),
        ),
    )

for (const change of [false, true])
  enabled.live(
    `F2 claimed Allow survives full Location reload: ${change ? "sender off, the send completes (convention)" : "on control"}`,
    () =>
      withDir((aDir) =>
        withDir((bDir) =>
          Effect.gen(function* () {
            const a = yield* party(yield* location(aDir, asking), "principal")
            const b = yield* party(yield* location(bDir), "principal")
            const sending = yield* call(a, "interlink", {
              sessionID: b.session.id,
              prompt: "claimed native reply",
            }).pipe(Effect.forkChild)
            const request = yield* asked(a.scoped, "interlink")
            const entered = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const bus = yield* Bus.Service
            const unsubscribe = yield* bus.listen((event) => {
              if (event.type !== Permission.Event.Replied.type) return Effect.void
              const data = event.data as Event.Data<typeof Permission.Event.Replied>
              return data.requestID === request.id && data.reply === "once"
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.asVoid)
                : Effect.void
            })
            yield* Effect.gen(function* () {
              const deciding = yield* reply(a.scoped, request.id, "once").pipe(Effect.forkChild)
              yield* Deferred.await(entered)
              yield* write(aDir, { ...asking, experimental: { interlink: { enabled: !change } } })
              const reloading = yield* layerReload(a.session.location).pipe(Effect.forkChild)
              const closed = yield* Fiber.join(reloading).pipe(Effect.timeoutOption("1 second"))
              if (Option.isNone(closed)) yield* Deferred.succeed(release, undefined)
              yield* Fiber.join(reloading)
              expect(Option.isSome(closed)).toBe(true)
              const service = yield* AcfInterlink.Service
              expect(yield* service.on(a.session)).toBe(!change)
              expect(yield* service.on(b.session)).toBe(true)
              yield* Deferred.succeed(release, undefined)
              yield* Fiber.join(deciding)
              const result = yield* Fiber.join(sending)
              const inbox = yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))
              expect(result.status).toBe("completed")
              expect(texts(inbox).some((text) => text.includes("claimed native reply"))).toBe(true)
            }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)), Effect.ensuring(unsubscribe))
          }),
        ),
      ),
  )

for (const initial of [false, true])
  enabled.live(
    `F3 native in-place config toggle ${initial ? "on to off" : "off to on"} refreshes the tool surface`,
    () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const settings = (on: boolean) => ({
            ...configuration,
            experimental: { interlink: { enabled: on } },
            automations: on,
          })
          const a = yield* party(yield* location(dir, settings(initial)), "principal")
          const names = (registry: Tool.Interface) =>
            registry.snapshot().pipe(Effect.map((snapshot) => snapshot.definitions.map((item) => item.name)))
          const automation = a.registry
            .list()
            .pipe(
              Effect.map((items) => items.some((item) => item.options?.namespace === "automation" && item.name === "list")),
            )
          expect((yield* names(a.registry)).includes("interlink")).toBe(initial)
          expect(yield* automation).toBe(initial)
          yield* write(dir, settings(!initial))
          yield* configReload(a.scoped)
          const service = yield* AcfInterlink.Service
          expect(yield* service.on(a.session)).toBe(!initial)
          // Wait for a registry reload after Config.Updated. Interlink reloads the whole registry too, so this does
          // not prove that automation requested its own reload.
          yield* eventually(automation.pipe(Effect.map((value) => value === !initial)))
          expect(yield* automation).toBe(!initial)
          const after = yield* names(a.registry)
          // Confusable: a full Location teardown does apply the switch in both directions.
          yield* layerReload(a.session.location)
          const fresh = yield* party(a.session.location, "principal")
          expect((yield* names(fresh.registry)).includes("interlink")).toBe(!initial)
          expect(after.includes("interlink")).toBe(!initial)
          expect(after.includes("session_status")).toBe(!initial)
        }),
      ),
  )

for (const mode of ["same", "changed", "explicit", "same-alias"] as const)
  enabled.live(`F4 new-start after ask preserves the authorized profile resource: ${mode}`, () =>
    withDir((aDir) =>
      withDir((bDir) =>
        Effect.gen(function* () {
          const one = { alias: "one", model: "test/parent" }
          const two = { alias: "two", model: "test/other" }
          const target = (reversed: boolean, remapped = false) => ({
            ...configuration,
            providers: { test: { models: { parent: {}, other: {}, third: { variants: [{ id: "fast" }] } } } },
            agents: {
              ...configuration.agents,
              profiled: {
                mode: "primary",
                permissions: allow,
                model_profiles: reversed
                  ? [two, one]
                  : [{ ...one, model: remapped ? "test/third#fast" : one.model }, two],
              },
            },
          })
          const sender = {
            ...configuration,
            agents: {
              ...configuration.agents,
              principal: {
                ...configuration.agents.principal,
                permissions: [
                  { action: "external_directory", resource: "*", effect: "allow" },
                  { action: "interlink", resource: "profiled", effect: "ask" },
                  { action: "interlink", resource: "profiled#one", effect: "allow" },
                  { action: "interlink", resource: "profiled#two", effect: "deny" },
                ],
              },
            },
          }
          const a = yield* party(yield* location(aDir, sender), "principal")
          const b = yield* party(yield* location(bDir, target(false)), "principal")
          const sending = yield* call(a, "interlink", {
            kind: "task",
            target_project: bDir,
            agent: "profiled",
            prompt: "start under my granted profile",
            ...(mode === "explicit" ? { model_profile: "one" } : {}),
          }).pipe(Effect.forkChild)
          const request = yield* asked(a.scoped, "interlink")
          expect(request.resources).toEqual(["profiled", "profiled#one"])
          if (mode !== "same") {
            yield* write(bDir, {
              ...target(mode !== "same-alias", mode === "same-alias"),
              experimental: { interlink: { enabled: true } },
            })
            yield* layerReload(b.session.location)
          }
          const permission = yield* permissionOf(a.scoped)
          expect(
            yield* permission.allows({
              sessionID: a.session.id,
              agent: Agent.ID.make(a.agent),
              action: "interlink",
              resources: ["profiled#two"],
            }),
          ).toBe(false)
          yield* reply(a.scoped, request.id, "once")
          const result = yield* Fiber.join(sending)
          const created =
            result.status === "completed"
              ? yield* Session.Service.use((sessions) => sessions.get(Session.ID.make(metadata(result).recipient)))
              : undefined
          expect(result.status).toBe(mode === "changed" ? "error" : "completed")
          if (created) expect(String(created.model?.id)).toBe(mode === "same-alias" ? "third" : "parent")
        }),
      ),
    ),
  )

// Observe the actual production function's child fiber, without replacing its control flow or adding a product export.
const source = await Bun.file(new URL("../../../../server/src/process.ts", import.meta.url)).text()
const compile = (text: string) => {
  const parsed = ts.createSourceFile("process.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const declarations: ts.VariableDeclaration[] = []
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "installRestartContinuity")
      declarations.push(node)
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  if (declarations.length !== 1) throw new Error("native function is not unique")
  return new Bun.Transpiler({ loader: "ts" }).transformSync(`const ${declarations[0].getText(parsed)};`)
}
// The baseline is a commit in ACF's history. A shallow clone or a source archive lacks it, and the F5 tests skip.
const baseline = "621054a489"
const present = Bun.spawnSync(["git", "cat-file", "-e", `${baseline}^{commit}`], { cwd: process.cwd() }).exitCode === 0
const before = present
  ? Bun.spawnSync(["git", "show", `${baseline}:packages/server/src/process.ts`], { cwd: process.cwd() })
  : undefined
if (before !== undefined && before.exitCode !== 0) throw new Error(before.stderr.toString())
const variants =
  before === undefined
    ? []
    : [
        { name: "baseline", body: compile(before.stdout.toString()) },
        { name: "current", body: compile(source) },
      ]
for (const failure of [false, true])
  test.skipIf(variants.length === 0)(
    `F5 the recovery fiber keeps native recovery's own exit after the post-step: ${failure ? "defect" : "success control"}`,
    async () => {
      for (const variant of variants) {
        const fibers: Fiber.Fiber<unknown, unknown>[] = []
        const observed = {
          ...Effect,
          forkScoped: <A, E, R>(body: Effect.Effect<A, E, R>) =>
            Effect.forkScoped(body).pipe(Effect.tap((fiber) => Effect.sync(() => fibers.push(fiber)))),
        }
        const install = new Function("Effect", "Exit", `${variant.body}; return installRestartContinuity;`)(
          observed,
          Exit,
        ) as (
          restart: { resumeSuspendedSessions: Effect.Effect<void> },
          after: Effect.Effect<void>,
        ) => Effect.Effect<void, never, Scope.Scope>
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const seen: string[] = []
              const marker = new Error("native recovery defect")
              const native = Effect.sync(() => seen.push("native")).pipe(
                Effect.andThen(failure ? Effect.die(marker) : Effect.void),
              )
              yield* install(
                { resumeSuspendedSessions: native },
                Effect.sync(() => {
                  seen.push("after")
                }),
              )
              expect(fibers).toHaveLength(1)
              const result = yield* Fiber.await(fibers[0])
              expect(seen).toEqual(["native", "after"])
              expect(Exit.isFailure(result)).toBe(failure)
            }),
          ),
        )
      }
    },
  )

for (const change of [false, true])
  enabled.live(
    `F6 a counted send from a captured callback after native config reload: ${change ? "sender off" : "on control"}`,
    () =>
      withDir((aDir) =>
        withDir((bDir) =>
          Effect.gen(function* () {
            const a = yield* party(yield* location(aDir), "principal")
            const b = yield* party(yield* location(bDir), "principal")
            yield* write(aDir, { ...configuration, experimental: { interlink: { enabled: !change } } })
            yield* configReload(a.scoped)
            const service = yield* AcfInterlink.Service
            expect(yield* service.on(a.session)).toBe(!change)
            expect(yield* service.on(b.session)).toBe(true)
            expect(yield* pendingAsks(a.scoped)).toEqual([])
            const result = yield* call(a, "interlink", { sessionID: b.session.id, prompt: "no ask send after reload" })
            const inbox = yield* Session.Service.use((sessions) => sessions.inbox(b.session.id))
            expect(result.status).toBe(change ? "error" : "completed")
            if (change) expect(inbox).toEqual([])
          }),
        ),
      ),
  )
