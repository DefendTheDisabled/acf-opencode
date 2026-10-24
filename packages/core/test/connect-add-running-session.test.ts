// Probe: does adding a provider account through Connect (code-mode OAuth completion) interrupt a running primary session
// and its foreground subagent at the same location? Credential-free; investigation only, no product code is changed.
// Author: Partner-Opus 2026-10-24T02:35-05:00 (ses_e933eb1a7ffejf94bTPTUg13X4) for Principal-Opus ses_e9e5c5a23ffeK0GTY4k9POcDy7.
//
// R (primary) calls the real `subagent` tool in the foreground; child C blocks in the latch tool `probe_wait`. While C is
// held, the probe runs the exact Core path the TUI's Connect dialog drives for a second account (Integration.oauth.connect +
// oauth.complete -> Credential.create, which makes the new row active and publishes credential.updated + credential.switched)
// and then the reactions the v2 Anthropic plugin performs on those events (integration.reload for its menu, model.reload when
// its zero-cost flag flips, provider reload). A third account is added while C's final answer is mid-stream.
// Controls at the same point: an explicit interrupt of R (the trace must show it), and a whole-location invalidation (the v2
// analogue of v1's instance.dispose), recorded for comparison.
// Harness limits: SessionRunnerModel is replaced (the model request does not resolve the credential), the real plugin is not
// loaded (its Core calls are emulated), and no HTTP server or TUI runs.
import { expect } from "bun:test"
import { Effect, Layer, Scope, Stream } from "effect"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { testEffect } from "./lib/effect"
import {
  Controls,
  callTool,
  newWorld,
  probe,
  quiesce,
  ready,
  say,
  sayWithHook,
  terminals,
  textsOf,
  until,
  type Trace,
} from "./track-e-harness"

const it = testEffect(Layer.empty)

const integrationID = Integration.ID.make("anthropic")
const methodID = Integration.MethodID.make("claude-probe")
const WATCHED = new Set([
  "credential.updated",
  "credential.switched",
  "integration.updated",
  "provider.updated",
  "model.updated",
])

type Mode = "add" | "interrupt-control" | "location-invalidate"

for (const mode of ["add", "interrupt-control", "location-invalidate"] as const satisfies readonly Mode[])
  it.live(
    `Connect add while a primary and its foreground subagent run: ${mode}`,
    () =>
      probe(`connect-add-${mode}`, (t: Trace) =>
        Effect.gen(function* () {
          const controls = new Controls()
          let hook: Effect.Effect<void> = Effect.void
          const w = yield* newWorld({
            trace: t,
            controls,
            steps: {
              R: [
                () => callTool("subagent", { agent: "reviewer", description: "child", prompt: "[[C]] work" }),
                () => say("R-DONE"),
              ],
              C: [
                () => callTool("probe_wait", { label: "w1" }),
                () =>
                  sayWithHook(
                    "C-DONE",
                    Effect.suspend(() => hook),
                  ),
              ],
            },
          })
          const scoped = w.rt.locations.get(w.location)
          const integrations = yield* Integration.Service.pipe(Effect.provide(scoped))
          const models = yield* Model.Service.pipe(Effect.provide(scoped))
          const providers = yield* Provider.Service.pipe(Effect.provide(scoped))
          const events: string[] = []
          yield* w.rt.bus.subscribe().pipe(
            Stream.runForEach((event: any) =>
              Effect.sync(() => {
                if (WATCHED.has(event.type)) events.push(event.type)
              }),
            ),
            Effect.forkIn(w.rt.scope, { startImmediately: true }),
          )
          let n = 0
          yield* integrations
            .transform((editor) =>
              editor.method.update({
                integrationID,
                method: { id: methodID, type: "oauth", label: "Claude Pro/Max (probe)" },
                authorize: () =>
                  Effect.succeed({
                    mode: "code" as const,
                    url: "https://example.invalid/authorize",
                    instructions: "Paste the code",
                    callback: (_code: string) =>
                      Effect.succeed(
                        Credential.OAuth.make({
                          type: "oauth",
                          methodID,
                          access: `aoa-pool:2:probe-handle-${++n}`,
                          refresh: "",
                          expires: 4_102_444_800_000,
                        }),
                      ),
                  }),
              }),
            )
            .pipe(Scope.provide(w.rt.scope))
          // The plugin's reactions to credential.updated / credential.switched / integration.updated, emulated.
          const pluginReactions = integrations
            .reload()
            .pipe(Effect.andThen(providers.reload()), Effect.andThen(models.reload()))
          // The credential rows each add created, in order, found by comparing the rows before and after it.
          const added: string[] = []
          const credentialIDs = Effect.map(integrations.get(integrationID), (info) =>
            (info?.connections ?? []).flatMap((connection) =>
              connection.type === "credential" ? [connection.id] : [],
            ),
          )
          const addAccount = Effect.gen(function* () {
            const before = new Set(yield* credentialIDs)
            const attempt = yield* integrations.oauth.connect({ integrationID, methodID })
            yield* integrations.oauth.complete({
              integrationID,
              attemptID: attempt.attemptID,
              code: "fake-code#fake-state",
            })
            added.push(...(yield* credentialIDs).filter((id) => !before.has(id)))
            yield* pluginReactions
          }).pipe(Effect.orDie)

          yield* addAccount // the account that already exists before the session starts
          yield* w.rt.sessions.prompt({ sessionID: w.root.id, text: "[[R]] task the reviewer", resume: true })
          yield* controls.reached("w1")
          const C = t.idOf("C")
          t.add("mark", { what: "C held inside probe_wait; R waiting on the foreground subagent call" })

          if (mode === "add") {
            yield* addAccount
            hook = addAccount // a third account, added while C's final answer streams
          }
          if (mode === "interrupt-control") yield* w.rt.sessions.interrupt(w.root.id)
          if (mode === "location-invalidate") {
            yield* w.rt.locations.invalidate(w.location)
            // The harness registers agents in memory, so a rebuilt location must be given them again (a real server reads
            // them from config); without this the next step fails with "Agent not found", a harness artifact.
            yield* ready(w.rt, w.location)
          }
          yield* controls.release("w1")

          if (mode === "add")
            yield* until("R finished", () => Effect.sync(() => textsOf(t, "R").includes("R-DONE")), 20_000)
          yield* quiesce(w.rt, 20_000)

          const info = yield* integrations.get(integrationID)
          const active = yield* integrations.connection.active(integrationID)
          const requestR1 = w.rt.script.requests.find((request) => request.key === "R" && request.n === 1)
          const verdicts = {
            rTerminals: terminals(t, "R").map((entry) => entry.kind),
            cTerminals: terminals(t, "C").map((entry) => entry.kind),
            rTexts: textsOf(t, "R"),
            cTexts: textsOf(t, "C"),
            rSawChildAnswer: requestR1?.rendered.some((line) => line.includes("C-DONE")) ?? false,
            requests: Object.fromEntries(w.rt.script.counts),
            rows: info?.connections.length ?? 0,
            // The row the last add created is the active one (each add makes one new row).
            activeIsNewest: added.length === 3 && active?.type === "credential" && active.id === added.at(-1),
            events: Object.fromEntries(
              [...WATCHED].map((type) => [type, events.filter((item) => item === type).length]),
            ),
            childLabelled: C !== undefined,
          }
          t.note("verdicts", verdicts)
          console.log(`CONNECT-ADD ${mode}`, JSON.stringify(verdicts))

          if (mode === "add") {
            expect(verdicts.rTerminals).toEqual(["succeeded"])
            expect(verdicts.cTerminals).toEqual(["succeeded"])
            expect(verdicts.cTexts).toContain("C-DONE")
            expect(verdicts.rTexts).toContain("R-DONE")
            expect(verdicts.rSawChildAnswer).toBe(true)
            expect(verdicts.requests).toEqual({ R: 2, C: 2 })
            expect(verdicts.rows).toBe(3)
            expect(verdicts.activeIsNewest).toBe(true)
            expect(verdicts.events["credential.updated"]).toBeGreaterThanOrEqual(3)
            expect(verdicts.events["credential.switched"]).toBeGreaterThanOrEqual(3)
          }
          if (mode === "interrupt-control") {
            // The instrument must see an interruption at this point: R stops and never produces its final answer.
            expect(verdicts.rTerminals).toContain("interrupted")
            expect(verdicts.rTexts).not.toContain("R-DONE")
          }
        }),
      ),
    60_000,
  )
