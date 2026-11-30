// CP-ocp-097 Part 2 joint proofs (17.8): the actual Plugin registry and its inventory, the actual runner load and
// manual seams, the actual ContextOwnership resolver and the actual ContextHandover writer/projector, together.
// The configuration scan is NOT re-run here: each Requests value passed to Plugin.activate is the shape that
// test/config/context-inventory.test.ts and test/plugin/supervisor-reload.test.ts prove the actual scan produces
// for the named state. Credential-free: the provider is an in-process HTTP fixture.
import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"
import { HOOK_BUDGETS } from "@opencode/plugin/effect/acf-context"
import type { ContextDomain, Projection } from "@opencode/plugin/effect/acf-context"
import type { Plugin as PluginSchema } from "@opencode/schema/plugin"
import { SessionEvent } from "@opencode/schema/session-event"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Instance } from "@opencode/core/instance/service"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import type { Plugin as PluginService } from "@opencode/core/plugin/service"
import { ContextFigure } from "@opencode/core/acf/context/figure"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextInventory } from "@opencode/core/acf/context/inventory"
import { ContextMeter } from "@opencode/core/acf/context/meter"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextOwnership } from "@opencode/core/acf/context/ownership"
import { ContextRelease } from "@opencode/core/acf/context/release"
import { ContextStore } from "@opencode/core/acf/context/store"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionContext } from "@opencode/core/session/context"
import { SessionExecution } from "@opencode/core/session/execution"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { handlerLayer } from "../../../../ai/test/lib/http"
import { frames, info as catalogInfo, model, outputs } from "../../fixture/cache-hold"
import { makePluginRunnerTestLayer } from "../../plugin/fixture"
import { advance, drain } from "../../lib/clock"
import { testEffect } from "../../lib/effect"
import { template } from "./suite"

interface RunState {
  model: SessionRunnerModel.Resolved
  requests: unknown[]
  failures: number
}
class Run extends Context.Service<Run, RunState>()("test/context-part2-joint") {}
const layer = Layer.unwrap(
  Effect.gen(function* () {
    const run: RunState = { model: model(), requests: [], failures: 0 }
    return makePluginRunnerTestLayer([
      LayerNodePlatform.httpClient.replace(
        handlerLayer((input) =>
          Effect.sync(() => {
            run.requests.push(JSON.parse(input.text))
            if (run.failures > 0) {
              run.failures--
              return input.respond(
                JSON.stringify({ type: "error", error: { type: "api_error", message: "retryfixture" } }),
                { status: 500, headers: { "content-type": "application/json" } },
              )
            }
            return input.respond(frames("end_turn", { input_tokens: 123, output_tokens: 1 }), {
              headers: { "content-type": "text/event-stream" },
            })
          }),
        ),
      ),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Snapshot.node.replace(Snapshot.noopLayer),
      ToolOutput.node.replace(outputs),
      SessionRunnerModel.node.replace(
        Layer.mock(SessionRunnerModel.Service, {
          // ACF: upstream v2.4.3 context preparation also calls select for the tool policy's catalog model.
          select: () => Effect.sync(() => ({ info: catalogInfo(run.model), variant: run.model.ref.variant })),
          resolve: () => Effect.sync(() => run.model),
        }),
      ),
      Model.node.replace(Layer.mock(Model.Service, { available: () => Effect.succeed([]) })),
    ]).pipe(Layer.provideMerge(Layer.succeed(Run, run)))
  }),
)
const it = testEffect(layer)

const ORIGINAL = "joint original content"
const LABEL = template.open
const ICM: PluginSchema.Source = { type: "package", target: "icm@3.0.0" }
// Plugin sources are absolute paths; "C:/..." is not one off Windows, so ContextInventory.source would not record it.
const JOINT = process.platform === "win32" ? "C:/cp097-joint" : "/cp097-joint"
const FORK: PluginSchema.Source = { type: "package", target: "icm-fork@1.0.0" }

type Setup = "register" | "inactive" | "fail" | "refuse" | "register-then-fail" | "late"
interface Spec {
  readonly id?: string
  readonly revision?: string
  readonly source?: PluginSchema.Source
  readonly owner?: string
  readonly api?: number
  readonly setup?: Setup
  readonly late?: Deferred.Deferred<void>
}
const failure = (source: PluginSchema.Source, error: string): PluginService.Failure => ({
  source,
  features: {},
  state: { status: "failed", error },
})

const setup = Effect.fn(function* (source: PluginSchema.Source = ICM) {
  const run = yield* Run
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  const session = yield* sessions.create({
    title: "part 2 joint",
    location: Location.Ref.make({ directory: location.directory, workspaceID: location.workspaceID }),
  })
  const bus = yield* Bus.Service
  yield* bus.publish(SessionEvent.Synthetic, { sessionID: session.id, text: ORIGINAL })
  const database = yield* Database.Service
  const db = database.db
  const owners = yield* ContextOwners.Service
  const store = yield* ContextStore.Service
  const runner = yield* SessionRunner.Service
  const plugins = yield* Plugin.Service
  yield* (yield* SessionCompaction.Service).transform((editor) => editor.configure({ auto: false, buffer: "20%" }))
  yield* (yield* Agent.Service).transform((editor) =>
    editor.update(Agent.defaultID, (agent) => {
      agent.mode = "primary"
    }),
  )
  const calls = { owns: 0, registered: 0, project: 0, preRender: [] as number[] }
  const behaviour = {
    owns: (): Effect.Effect<boolean> => Effect.succeed(true),
    preRender: (): Effect.Effect<void> => Effect.void,
    project: (): Effect.Effect<Projection> => Effect.succeed({ figure: 123, overTrigger: false }),
    prepared: (): Effect.Effect<void> => Effect.void,
  }
  const domains: ContextDomain[] = []
  const owner = (spec: Spec = {}): Plugin.Generation => ({
    id: spec.id ?? "icm",
    revision: spec.revision ?? "1",
    source: spec.source ?? source,
    effect: (ctx) =>
      Effect.gen(function* () {
        const mode = spec.setup ?? "register"
        if (mode === "fail") return yield* Effect.die(new Error("owner setup failed"))
        if (mode === "inactive") return
        const domain = ctx.context
        if (!domain) return yield* Effect.die(new Error("actual activation lacks ctx.context"))
        domains.push(domain)
        const register = domain
          .register({
            owner: spec.owner ?? spec.id ?? "icm",
            api: spec.api ?? 1,
            labels: template,
            owns: () =>
              Effect.suspend(() => {
                calls.owns++
                return behaviour.owns()
              }),
            hooks: {
              preRender: (facts) =>
                Effect.suspend(() => {
                  calls.preRender.push(facts.revision)
                  return behaviour.preRender()
                }),
              project: () =>
                Effect.suspend(() => {
                  calls.project++
                  return behaviour.project()
                }),
              floor: () => Effect.succeed({}),
              prepared: () => Effect.suspend(() => behaviour.prepared()),
              lifecycle: () => Effect.void,
            },
          })
          .pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                calls.registered++
              }),
            ),
          )
        if (mode === "late") {
          yield* Deferred.await(spec.late!).pipe(Effect.andThen(register), Effect.orDie, Effect.forkScoped)
          return
        }
        // ICM reports itself inactive on a refused registration; its setup resolves (porter ISC 15556).
        if (mode === "refuse") return yield* register.pipe(Effect.ignore)
        yield* register.pipe(Effect.orDie)
        if (mode === "register-then-fail") return yield* Effect.die(new Error("a later setup step failed"))
      }),
  })
  const settle = (
    generations: readonly Plugin.Generation[],
    requested: readonly string[],
    failures: PluginService.Failure[] = [],
  ) => plugins.activate(generations, failures, { complete: true, requested: new Set(requested) })
  const unsettled = (generations: readonly Plugin.Generation[], reason: string, requested: readonly string[] = []) =>
    plugins.activate(generations, [], { complete: false, requested: new Set(requested), reason })
  // Unload Y without any removal evidence, so a later failed setup cannot fall back to the first generation.
  const unload = () => unsettled([], "test: unload between activations")
  const prompt = () =>
    sessions
      .prompt({ sessionID: session.id, text: "continue", resume: false })
      .pipe(Effect.andThen(runner.drain({ sessionID: session.id })))
  const input = { sessionID: session.id, parentID: session.parentID, agent: Agent.defaultID, model: run.model.ref }
  const handover: ContextOwnership.Handover = (sessionID, value) =>
    ContextHandover.handover(sessionID, value).pipe(
      Effect.provideService(Database.Service, database),
      Effect.provideService(Bus.Service, bus),
    )
  const fixture = {
    run,
    sessions,
    session,
    bus,
    db,
    owners,
    store,
    runner,
    plugins,
    calls,
    behaviour,
    domains,
    owner,
    settle,
    unsettled,
    unload,
    prompt,
    input,
    handover,
  }
  const initial = ContextInventory.source(source)!
  yield* settle([owner()], [initial])
  yield* prompt()
  const enrolled = (yield* store.session(session.id))!
  expect(enrolled.owner).toBe("icm")
  expect(enrolled.ownerSource).toBe(initial)
  expect(calls.preRender).toHaveLength(1)
  expect(JSON.stringify(run.requests.at(-1))).toContain(LABEL)
  return fixture
})
type Fixture = Effect.Success<ReturnType<typeof setup>>

const marks = (message: SessionMessage.Info) => {
  const value = message.metadata?.acf
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as { readonly copyOf?: unknown; readonly handover?: { readonly owner?: unknown } })
    : undefined
}
const ledger = Effect.fn(function* (f: Fixture) {
  const seqs = new Map(
    (yield* f.db
      .select({ id: SessionMessageTable.id, seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, f.session.id))
      .all()
      .pipe(Effect.orDie)).map((row) => [row.id, row.seq] as const),
  )
  const rows = (yield* f.sessions.messages({ sessionID: f.session.id, order: "asc" })).map((message) => ({
    message,
    seq: seqs.get(message.id)!,
  }))
  return {
    rows,
    boundaries: rows.filter((row) => row.message.type === "compaction" && marks(row.message)?.handover !== undefined),
    copies: rows.filter((row) => typeof marks(row.message)?.copyOf === "string"),
    state: yield* f.store.session(f.session.id),
  }
})
const sent = (f: Fixture) => JSON.stringify(f.run.requests.at(-1))

/** Exactly one actual handover unit: one completed marked boundary plus one copy per presented row, contiguous. */
const handedOver = Effect.fn(function* (f: Fixture) {
  const l = yield* ledger(f)
  expect(l.boundaries).toHaveLength(1)
  const boundary = l.boundaries[0]!
  expect(boundary.message).toMatchObject({ type: "compaction", status: "completed" })
  expect(marks(boundary.message)?.handover).toEqual({ owner: "icm" })
  expect(l.state?.owner).toBe("icm")
  expect(l.state?.handoverID).toBe(boundary.message.id)
  expect(f.owners.mode(l.state, f.session.id)).toBe("native")
  const presented = l.rows.filter(
    (row) =>
      row.seq < boundary.seq && row.message.type !== "compaction" && InstructionState.kind(row.message) !== "update",
  )
  expect(presented.length).toBeGreaterThan(2)
  expect(l.copies.map((row) => marks(row.message)?.copyOf)).toEqual(presented.map((row) => row.message.id))
  expect(l.copies.map((row) => row.seq)).toEqual(l.copies.map((_, index) => boundary.seq + index + 1))
  expect(presented.some((row) => row.message.type === "synthetic" && row.message.text === ORIGINAL)).toBe(true)
  return { ...l, boundary }
})
/** No handover: no boundary, no copy, no pointer; the owner row is unchanged and the gate stays managed. */
const held = Effect.fn(function* (f: Fixture) {
  const l = yield* ledger(f)
  expect(l.boundaries).toEqual([])
  expect(l.copies).toEqual([])
  expect(l.state?.owner).toBe("icm")
  expect(l.state?.handoverID).toBeUndefined()
  expect(f.owners.mode(l.state, f.session.id)).toBe("managed")
  return l
})
/** The next native request is the copied transcript: original text, no owner labels, no administrative marks. */
const nativeRequest = (f: Fixture) => {
  expect(sent(f)).toContain(ORIGINAL)
  expect(sent(f)).not.toContain(LABEL)
  expect(sent(f)).not.toContain("copyOf")
  expect(sent(f)).not.toContain('"handover"')
}

// ---- 17.8 trigger discrimination: positives (each hands over exactly once) -------------------------------------

const positives: ReadonlyArray<{
  readonly name: string
  readonly source?: PluginSchema.Source
  readonly change: (f: Fixture) => Effect.Effect<void>
}> = [
  {
    // config/context-inventory.test.ts "removed entry": complete, Y absent from the requests.
    name: "Y's configuration entry is removed with a loss-free request list",
    change: (f) => f.settle([], []),
  },
  {
    // ICM enabled:false registers a minimal owner whose owns always answers false (porter ISC 15570).
    name: "Y registers again and declines its sessions (ICM enabled:false)",
    change: (f) =>
      Effect.gen(function* () {
        f.behaviour.owns = () => Effect.succeed(false)
        yield* f.settle([f.owner({ revision: "2" })], ["icm"])
      }),
  },
  {
    // config/context-inventory.test.ts "discovered folder deletion is absence": the path leaves the requests.
    name: "a folder-discovered Y's folder is deleted (disclosed residual)",
    source: { type: "local", path: `${JOINT}/.opencode/plugins/icm.ts` },
    change: (f) => f.settle([], []),
  },
  {
    // supervisor-reload.test.ts "unrelated failed setups and TUI-only skips leave a loss-free final inventory".
    name: "Y is removed while an unrelated plugin fails setup and another fails its install",
    change: (f) =>
      f.settle(
        [{ id: "broken", revision: "1", effect: () => Effect.die(new Error("unrelated setup failed")) }],
        ["broken", "other"],
        [failure({ type: "package", target: "other@1.0.0" }, "unrelated install failed")],
      ),
  },
  {
    name: "Y is removed while a TUI-only plugin is installed (requested, skipped by the server)",
    change: (f) => f.settle([], [ContextInventory.source(`${JOINT}/tui-only`)!]),
  },
]

for (const scenario of positives)
  it.effect(`17.8 positive: ${scenario.name} -> exactly one actual boundary and copies`, () =>
    Effect.gen(function* () {
      const f = yield* setup(scenario.source)
      const hooked = f.calls.preRender.length
      yield* scenario.change(f)
      yield* f.prompt()
      const first = yield* handedOver(f)
      nativeRequest(f)
      // The owner is never called for the handed-over session.
      expect(f.calls.preRender).toHaveLength(hooked)
      yield* f.prompt()
      const second = yield* handedOver(f)
      expect(second.boundary.message.id).toBe(first.boundary.message.id)
      expect(second.copies.map((row) => row.message.id)).toEqual(first.copies.map((row) => row.message.id))
      expect(f.calls.preRender).toHaveLength(hooked)
      nativeRequest(f)
    }),
  )

// ---- 17.8 trigger discrimination: confusable controls (each hands over nothing) --------------------------------

const confusables: ReadonlyArray<{
  readonly name: string
  readonly source?: PluginSchema.Source
  readonly change: (f: Fixture) => Effect.Effect<void>
  /** The owner is registered and accepting afterwards, so its hooks run on the next prompt. */
  readonly registered?: boolean
  readonly reason?: string
  readonly status?: ContextOwners.Status
}> = [
  {
    // plugin.ts: a failed replacement restores the previous generation (context-inventory.test.ts fallback case).
    name: "a reload whose new build fails keeps the old generation running",
    change: (f) => f.settle([f.owner({ revision: "2", setup: "fail" })], ["icm"]),
    registered: true,
  },
  {
    // context-inventory.test.ts: requests are captured before scan exclusions (empty output folder stays requested).
    name: "a rebuild empties Y's output folder, so the scan drops Y for a moment",
    change: (f) => f.settle([], ["icm"]),
    reason: "remove its configuration entry",
  },
  {
    name: "a configuration document saved half-written fails parse or validation",
    change: (f) => f.unsettled([], "Invalid configuration document"),
    reason: "Invalid configuration document",
  },
  {
    name: "a malformed item in Y's own plugin entry is discarded at normalization with a diagnostic",
    change: (f) => f.unsettled([], "plugin list item discarded during normalization"),
    reason: "discarded during normalization",
  },
  {
    name: "a configuration document read failure",
    change: (f) => f.unsettled([], "Configuration document could not be read"),
    reason: "could not be read",
  },
  {
    name: "a plugin-folder read failure",
    change: (f) => f.unsettled([], "Plugin source directory could not be read"),
    reason: "could not be read",
  },
  {
    // The actual registry's activation-wide failure: a duplicate-ID activation dies after Y's loss-free removal.
    name: "an activation-wide error (duplicate plugin IDs) follows Y's removal",
    change: (f) =>
      Effect.gen(function* () {
        yield* f.settle([], [])
        const duplicate: Plugin.Generation = { id: "duplicate", revision: "1", effect: () => Effect.void }
        const failed = yield* f.settle([duplicate, duplicate], []).pipe(Effect.exit)
        expect(Exit.isFailure(failed)).toBe(true)
      }),
    reason: "not completed",
  },
  {
    // supervisor.ts catchCause on a failed reload: registry.hold() released at once withdraws certification.
    name: "an activation-wide source failure (the supervisor's hold-and-release) follows Y's removal",
    change: (f) =>
      Effect.gen(function* () {
        yield* f.settle([], [])
        yield* yield* f.plugins.hold()
      }),
    reason: "not completed",
  },
  {
    // context-inventory.test.ts: a missing explicit directory stays among the requests.
    name: "an explicit local entry for Y whose directory was deleted stays managed",
    source: { type: "local", path: `${JOINT}/external/icm` },
    change: (f) =>
      f.settle(
        [],
        [ContextInventory.source(`${JOINT}/external/icm`)!],
        [failure({ type: "local", path: `${JOINT}/external/icm` }, "plugin directory not found")],
      ),
    reason: "remove its configuration entry",
  },
  {
    name: "an unrelated experimental edit leaves Y listed and running",
    change: (f) =>
      f.settle([f.owner(), { id: "unrelated", revision: "1", effect: () => Effect.void }], ["icm", "unrelated"]),
    registered: true,
  },
  {
    name: "Y's setup fails",
    change: (f) => f.unload().pipe(Effect.andThen(f.settle([f.owner({ revision: "2", setup: "fail" })], ["icm"]))),
    reason: "loaded but has not registered",
  },
  {
    // supervisor-reload.test.ts "module failed before ID": the request stays, no ID is loaded.
    name: "Y's module fails before declaring an ID",
    change: (f) =>
      f.unload().pipe(Effect.andThen(f.settle([], ["icm"], [failure(ICM, "module failed before declaring an ID")]))),
    reason: "remove its configuration entry",
  },
  {
    name: "Y's package install failed",
    change: (f) => f.unload().pipe(Effect.andThen(f.settle([], ["icm"], [failure(ICM, "install failed")]))),
    reason: "remove its configuration entry",
  },
  {
    // supervisor.ts apply(immediate, false): pending installs never certify the request list.
    name: "Y's package install is still pending",
    change: (f) => f.unload().pipe(Effect.andThen(f.unsettled([], "Plugin package installation is pending", ["icm"]))),
    reason: "installation is pending",
  },
  {
    // Positive-ID guard (delta D1): Y's old source is no longer requested, but a plugin with Y's ID is loaded.
    name: "Y loads but returns inactive without registering, from a moved source",
    change: (f) =>
      f.unload().pipe(Effect.andThen(f.settle([f.owner({ source: FORK, setup: "inactive" })], ["icm-fork"]))),
    reason: "loaded but has not registered",
  },
  {
    name: "Y's register is refused for an incompatible API major (Y is incompatible)",
    change: (f) =>
      f.unload().pipe(Effect.andThen(f.settle([f.owner({ source: FORK, api: 2, setup: "refuse" })], ["icm-fork"]))),
    reason: "loaded but has not registered",
    status: "incompatible",
  },
  {
    name: "Y's register is refused for an owner ID mismatch",
    change: (f) =>
      f
        .unload()
        .pipe(Effect.andThen(f.settle([f.owner({ source: FORK, owner: "not-icm", setup: "refuse" })], ["icm-fork"]))),
    reason: "loaded but has not registered",
  },
  {
    name: "Y's register conflicts with an earlier owner",
    change: (f) =>
      f
        .unload()
        .pipe(
          Effect.andThen(
            f.settle(
              [
                f.owner({ id: "earlier", source: { type: "package", target: "earlier@1.0.0" } }),
                f.owner({ source: FORK, setup: "refuse" }),
              ],
              ["earlier", "icm-fork"],
            ),
          ),
          Effect.andThen(Effect.sync(() => expect(f.owners.current()?.input.owner).toBe("earlier"))),
        ),
    reason: "loaded but has not registered",
  },
  {
    name: "Y registers, then disposes its registration because a later setup step fails",
    change: (f) =>
      f
        .unload()
        .pipe(
          Effect.andThen(f.settle([f.owner({ source: FORK, setup: "register-then-fail" })], ["icm-fork"])),
          Effect.andThen(Effect.sync(() => expect(f.calls.registered).toBe(2))),
        ),
    reason: "loaded but has not registered",
  },
]

for (const scenario of confusables)
  it.effect(`17.8 confusable: ${scenario.name} -> no boundary, no copies`, () =>
    Effect.gen(function* () {
      const f = yield* setup(scenario.source)
      yield* scenario.change(f)
      for (const _ of [0, 1]) {
        const hooked = f.calls.preRender.length
        yield* f.prompt()
        yield* held(f)
        expect(sent(f)).toContain(ORIGINAL)
        if (scenario.registered) {
          expect(f.calls.preRender).toHaveLength(hooked + 1)
          expect(sent(f)).toContain(LABEL)
        }
        if (!scenario.registered) {
          expect(f.calls.preRender).toHaveLength(hooked)
          expect(f.owners.reason(f.session.id)).toContain(scenario.reason!)
        }
        if (scenario.status) expect(f.owners.status((yield* f.store.session(f.session.id))!)).toBe(scenario.status)
      }
    }),
  )

it.effect("17.8 confusable: an ordinary reload of Y is waited out by the runner and hands over nothing", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const requests = f.run.requests.length
    const release = yield* f.plugins.hold()
    const pending = yield* f.prompt().pipe(Effect.forkChild({ startImmediately: true }))
    yield* drain
    expect(f.run.requests).toHaveLength(requests)
    // The reload disposes the old registration before the new one registers; the runner is still waiting.
    yield* f.settle([f.owner({ revision: "2" })], ["icm"])
    expect(f.plugins.contextInventory!().complete).toBe(false)
    yield* drain
    expect(f.run.requests).toHaveLength(requests)
    yield* release
    yield* Fiber.join(pending)
    yield* held(f)
    expect(f.calls.registered).toBe(2)
    expect(f.calls.preRender).toHaveLength(2)
    expect(sent(f)).toContain(LABEL)
  }),
)

it.effect("17.8 confusable: Y registers late, after its activation; nothing is handed over before or after", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const late = yield* Deferred.make<void>()
    yield* f.unload()
    yield* f.settle([f.owner({ source: FORK, setup: "late", late })], ["icm-fork"])
    yield* f.prompt()
    yield* held(f)
    expect(f.owners.reason(f.session.id)).toContain("loaded but has not registered")
    expect(f.calls.preRender).toHaveLength(1)
    yield* Deferred.succeed(late, undefined)
    yield* advance(() => f.owners.get("icm") !== undefined)
    yield* f.prompt()
    const l = yield* held(f)
    expect(l.state?.ownerSource).toBe("icm-fork")
    expect(f.calls.preRender).toHaveLength(2)
    expect(sent(f)).toContain(LABEL)
  }),
)

it.effect("17.8 confusable: Y failing on hook throws and timeouts stays managed and is never handed over", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const started = { value: yield* Deferred.make<void>() }
    // Consecutive failures of the same hooks fail the owner, without changing managed/native mode.
    f.behaviour.preRender = () => Effect.die(new Error("preRender failed"))
    f.behaviour.project = () => Deferred.succeed(started.value, undefined).pipe(Effect.andThen(Effect.never))
    f.behaviour.prepared = () => Effect.die(new Error("prepared failed"))
    for (const attempt of [1, 2]) {
      const pending = yield* f.prompt().pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(started.value)
      yield* drain
      yield* TestClock.adjust(HOOK_BUDGETS.project + 1)
      expect((yield* Fiber.join(pending))._tag).toBe("Success")
      expect(f.owners.status((yield* f.store.session(f.session.id))!)).toBe(attempt === 1 ? "active" : "failing")
      started.value = yield* Deferred.make<void>()
    }
    const l = yield* held(f)
    expect(f.owners.status(l.state)).toBe("failing")
    // The next load resolves against the failing owner: still managed, still no boundary.
    f.behaviour.preRender = () => Effect.void
    f.behaviour.project = () => Effect.succeed({ figure: 123, overTrigger: false })
    f.behaviour.prepared = () => Effect.void
    yield* f.prompt()
    yield* held(f)
    expect(f.calls.preRender).toHaveLength(4)
    // A reloaded registration whose owns throws: failing again, and a failure is never a decline (17.2, :2238 (c)).
    // Later successful hooks in the same step may clear the failing status, so the durable cause is the evidence.
    f.behaviour.owns = () => Effect.die(new Error("owns failed"))
    yield* f.settle([f.owner({ revision: "2" })], ["icm"])
    const asks = f.calls.owns
    yield* f.prompt()
    yield* held(f)
    expect(f.calls.owns).toBeGreaterThan(asks)
    expect(f.owners.reason(f.session.id)).toContain("owns failed")
    // The session stays managed by the owner: its hooks still run, nothing is cached, owns is asked again next load.
    expect(f.calls.preRender).toHaveLength(5)
    f.behaviour.owns = () => Effect.succeed(true)
    const again = f.calls.owns
    yield* f.prompt()
    yield* held(f)
    expect(f.calls.owns).toBeGreaterThan(again)
    expect(f.calls.preRender).toHaveLength(6)
    expect(f.owners.status((yield* f.store.session(f.session.id))!)).toBe("active")
  }),
)

it.effect(
  "17.18 item 4: an owns false past its budget is no answer; the same false within budget hands over exactly once",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const asked = yield* Queue.unbounded<void>()
      f.behaviour.owns = () =>
        Queue.offer(asked, undefined).pipe(Effect.andThen(Effect.sleep(HOOK_BUDGETS.owns + 25)), Effect.as(false))
      // A deliberate reload replaces the registration, so its cached true answer is discarded.
      yield* f.settle([f.owner({ revision: "2" })], ["icm"])
      for (const _ of [1, 2]) {
        const asks = f.calls.owns
        const requests = f.run.requests.length
        const pending = yield* f.prompt().pipe(Effect.forkChild({ startImmediately: true }))
        yield* Queue.take(asked)
        yield* TestClock.adjust(HOOK_BUDGETS.owns + 25)
        yield* Fiber.join(pending)
        yield* held(f)
        // Nothing was cached: every later load asks again, and the prompt still sends its one request.
        expect(f.calls.owns).toBeGreaterThan(asks)
        expect(f.run.requests).toHaveLength(requests + 1)
        expect(f.owners.reason(f.session.id)).toBeUndefined()
      }
      f.behaviour.owns = () => Effect.succeed(false)
      yield* f.prompt()
      yield* handedOver(f)
      nativeRequest(f)
    }),
)

it.effect(
  "17.8 confusable: while activation has not completed nothing is handed over; once it settles, exactly once",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const release = yield* f.plugins.hold()
      yield* f.settle([], [])
      expect(f.plugins.contextInventory!().complete).toBe(false)
      // The runner cannot resolve while held (it awaits activation). Drive the same resolver and real writer directly.
      const direct = ContextOwnership.make({
        db: f.db,
        owners: f.owners,
        store: f.store,
        inventory: () => f.plugins.contextInventory!(),
        handover: f.handover,
      })
      expect(yield* direct.resolve(f.input)).toBe("managed")
      yield* held(f)
      expect(f.owners.reason(f.session.id)).toContain("pending")
      const pending = yield* f.prompt().pipe(Effect.forkChild({ startImmediately: true }))
      yield* release
      yield* Fiber.join(pending)
      yield* handedOver(f)
      nativeRequest(f)
      expect(yield* direct.resolve(f.input)).toBe("native")
      yield* handedOver(f)
    }),
)

it.effect(
  "17.8 confusable: Y removed during a retry wait is deferred; the retry lands before the next step's single boundary",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      f.run.failures = 1
      const scheduled = yield* Queue.unbounded<{ readonly id: SessionMessage.ID; readonly at: number }>()
      yield* f.bus.subscribe(SessionEvent.RetryScheduled).pipe(
        Stream.runForEach((event) => Queue.offer(scheduled, { id: event.data.assistantMessageID, at: event.data.at })),
        Effect.forkScoped({ startImmediately: true }),
      )
      const active = yield* f.prompt().pipe(Effect.forkScoped)
      const retry = yield* Effect.raceFirst(
        Queue.take(scheduled),
        Fiber.join(active).pipe(Effect.andThen(Effect.die("runner ended before a retry was scheduled"))),
      )
      yield* f.settle([], [])
      yield* TestClock.setTime(retry.at)
      yield* Fiber.join(active)
      const deferred = yield* held(f)
      const answered = deferred.rows.find((row) => row.message.id === retry.id)!
      expect(answered.message).toMatchObject({ type: "assistant" })
      // M-6: the handover is owed and was deferred by the runner's own resolve (resumed retry). The real resolver,
      // asked for that resumed continuation, still defers without writing.
      const direct = ContextOwnership.make({
        db: f.db,
        owners: f.owners,
        store: f.store,
        inventory: () => f.plugins.contextInventory!(),
        handover: f.handover,
      })
      expect(yield* direct.resolve({ ...f.input, resumed: true })).toBe("managed")
      // The shared Core gate must refuse a real native entry now. Automatic compaction is switched on, so a skip
      // can come only from the gate, never from auto:false (compaction.ts skips overflow when auto is off).
      const compaction = yield* SessionCompaction.Service
      const context = yield* SessionContext.Service
      yield* compaction.transform((editor) => editor.configure({ auto: true, buffer: "20%" }))
      const selected = yield* context.select(f.session.id)
      const loaded = yield* context.load(selected, yield* context.serving(selected.session))
      expect(loaded.presentation?.state.owner).toBe("icm")
      const requests = f.run.requests.length
      const compactions = deferred.rows.filter((row) => row.message.type === "compaction").length
      expect(yield* compaction.compact({ reason: "overflow", context: loaded })).toEqual({ status: "skipped" })
      expect(f.run.requests).toHaveLength(requests)
      const gated = yield* held(f)
      expect(gated.rows.filter((row) => row.message.type === "compaction")).toHaveLength(compactions)
      expect(gated.rows.map((row) => row.message.id)).toEqual(deferred.rows.map((row) => row.message.id))
      yield* compaction.transform((editor) => editor.configure({ auto: false, buffer: "20%" }))
      yield* f.prompt()
      const unit = yield* handedOver(f)
      expect(answered.seq).toBeLessThan(unit.boundary.seq)
      expect(unit.copies.some((row) => marks(row.message)?.copyOf === retry.id)).toBe(true)
      expect(
        unit.rows.filter((row) => row.message.type === "assistant" && row.seq > unit.boundary.seq + unit.copies.length),
      ).toHaveLength(1)
    }),
)

// ---- Lifecycle chains through the same resolver (17.4 return / revert; porter 15488) ---------------------------

const revert = Effect.fn(function* (f: Fixture, messageID: SessionMessage.ID) {
  const staged = yield* f.sessions.revert.stage({ sessionID: f.session.id, messageID })
  yield* f.sessions.revert.commit(f.session.id)
  return staged
})

it.effect(
  "handover -> revert -> hands over again while Y stays removed -> revert -> Y named again resumes labels without a handover",
  () =>
    Effect.gen(function* () {
      const f = yield* setup()
      yield* f.settle([], [])
      yield* f.prompt()
      const first = yield* handedOver(f)
      nativeRequest(f)
      expect((yield* revert(f, first.boundary.message.id)).messageID).toBe(first.boundary.message.id)
      const reverted = yield* ledger(f)
      expect(reverted.boundaries).toEqual([])
      expect(reverted.copies).toEqual([])
      expect(reverted.state?.owner).toBe("icm")
      expect(reverted.state?.handoverID).toBeUndefined()
      // Y is still removed and the inventory still complete: the next use hands over again, exactly once.
      yield* f.prompt()
      const second = yield* handedOver(f)
      expect(second.boundary.message.id).not.toBe(first.boundary.message.id)
      // A revert to a copy inside the unit is normalized to its boundary and removes the whole unit.
      expect((yield* revert(f, second.copies[1]!.message.id)).messageID).toBe(second.boundary.message.id)
      const hooked = f.calls.preRender.length
      yield* f.settle([f.owner({ revision: "2" })], ["icm"])
      yield* f.prompt()
      const resumed = yield* held(f)
      expect(resumed.state?.ownerSource).toBe("icm")
      expect(f.calls.preRender).toHaveLength(hooked + 1)
      expect(sent(f)).toContain(LABEL)
      expect(sent(f)).toContain(ORIGINAL)
    }),
)

it.effect("handover -> return -> revert keeps owner state, removes the historical unit and stays managed", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const before = (yield* f.store.session(f.session.id))!
    const committed = yield* f.domains[0]!.commit(f.session.id, {
      base: before.revision,
      author: { kind: "operator" },
      records: [],
      state: { version: 1, blob: { kept: "owner state" } },
    })
    expect(committed.ok).toBe(true)
    const stateful = (yield* f.store.session(f.session.id))!
    yield* f.settle([], [])
    yield* f.prompt()
    const unit = yield* handedOver(f)
    expect(unit.state?.state).toEqual(stateful.state)
    nativeRequest(f)
    // Return: Y is installed again and accepts.
    yield* f.settle([f.owner({ revision: "2" })], ["icm"])
    yield* f.prompt()
    const returned = yield* ledger(f)
    expect(returned.boundaries.map((row) => row.message.id)).toEqual([unit.boundary.message.id])
    expect(returned.copies.map((row) => row.message.id)).toEqual(unit.copies.map((row) => row.message.id))
    expect(returned.state?.handoverID).toBeUndefined()
    expect(returned.state?.enrolledSeq).toBeGreaterThan(unit.copies.at(-1)!.seq)
    expect(returned.state?.revision).toBeGreaterThan(unit.state!.revision)
    expect(returned.state?.state).toEqual(stateful.state)
    expect(f.owners.mode(returned.state, f.session.id)).toBe("managed")
    expect(f.calls.preRender.at(-1)).toBe(returned.state!.revision)
    expect(sent(f)).toContain(LABEL)
    // Revert into the historical unit (pointer already cleared): the whole unit goes; state and ownership stay.
    expect((yield* revert(f, unit.copies[0]!.message.id)).messageID).toBe(unit.boundary.message.id)
    const after = yield* held(f)
    expect(after.state?.state).toEqual(stateful.state)
    expect(after.rows.every((row) => row.seq < unit.boundary.seq)).toBe(true)
    const hooked = f.calls.preRender.length
    yield* f.prompt()
    yield* held(f)
    expect(f.calls.preRender).toHaveLength(hooked + 1)
    expect(sent(f)).toContain(LABEL)
    expect(sent(f)).toContain(ORIGINAL)
  }),
)

// ---- Status mode and the actual fresh-attach meter, composed with the real handover and return -----------------

const meter = Effect.fn(function* (f: Fixture) {
  const figures = yield* ContextFigure.Service
  const release = yield* ContextRelease.Service
  // The server's session.get calls exactly ContextMeter.attach(instances, info); this Instance supplies the actual
  // Location services the runner wrote, not substitutes.
  const instances: Instance.Interface = {
    live: () => Effect.succeed(true),
    provide: () => (effect) =>
      effect.pipe(
        Effect.provideService(ContextFigure.Service, figures),
        Effect.provideService(ContextRelease.Service, release),
      ) as never,
  }
  const info = yield* f.sessions.get(f.session.id)
  return {
    attached: yield* ContextMeter.attach(instances, info),
    status: yield* release.status(f.session.id),
    cached: figures.get(f.session.id),
  }
})

it.effect("status mode and the fresh-attach meter follow the actual handover and return", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const managed = yield* meter(f)
    expect(managed.status).toEqual({ enrolled: true, mode: "managed", owner: "icm", status: "active" })
    expect(managed.attached.acfContextFigure?.figure).toBe(123)
    yield* f.settle([], [])
    yield* f.prompt()
    yield* handedOver(f)
    const native = yield* meter(f)
    expect(native.status).toEqual({ enrolled: true, mode: "native", owner: "icm", status: "absent" })
    // The successful handover discards it, so even a return without preparation cannot resurrect it.
    expect(native.cached).toBeUndefined()
    expect(Object.hasOwn(native.attached, "acfContextFigure")).toBe(false)
    // A deliberate decline from the registered owner keeps the session native for the gate and the meter.
    f.behaviour.owns = () => Effect.succeed(false)
    yield* f.settle([f.owner({ revision: "2" })], ["icm"])
    yield* f.prompt()
    expect((yield* meter(f)).status).toEqual({ enrolled: true, mode: "native", owner: "icm", status: "active" })
    expect(Object.hasOwn((yield* meter(f)).attached, "acfContextFigure")).toBe(false)
    // Return through the next preparation: the meter shows that preparation's own figure.
    f.behaviour.owns = () => Effect.succeed(true)
    f.behaviour.project = () => Effect.succeed({ figure: 456, overTrigger: false })
    yield* f.settle([f.owner({ revision: "3" })], ["icm"])
    yield* f.prompt()
    const returned = yield* meter(f)
    expect(returned.status).toEqual({ enrolled: true, mode: "managed", owner: "icm", status: "active" })
    expect(returned.attached.acfContextFigure?.figure).toBe(456)
  }),
)

it.effect("a manual return without preparation cannot resurrect the handover's cached owner figure", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    expect((yield* meter(f)).attached.acfContextFigure?.figure).toBe(123)
    yield* f.settle([], [])
    yield* f.prompt()
    yield* handedOver(f)
    yield* f.settle([f.owner({ revision: "2" })], ["icm"])
    const requests = f.run.requests.length
    const projects = f.calls.project
    const hooks = f.calls.preRender.length
    yield* f.sessions.compact({ sessionID: f.session.id })
    yield* f.runner.drain({ sessionID: f.session.id })
    const returned = yield* meter(f)
    const rows = yield* ledger(f)
    expect(rows.rows.filter((row) => row.message.type === "compaction").at(-1)?.message).toMatchObject({
      type: "compaction",
      status: "failed",
      error: { type: "context-managed" },
    })
    expect(f.run.requests).toHaveLength(requests)
    expect(f.calls.project).toBe(projects)
    expect(f.calls.preRender).toHaveLength(hooks)
    expect(returned.status).toEqual({ enrolled: true, mode: "managed", owner: "icm", status: "active" })
    expect(Object.hasOwn(returned.attached, "acfContextFigure")).toBe(false)
    expect(returned.cached).toBeUndefined()
    // The ordinary managed preparation still supplies its new observation, rather than suppressing all figures.
    f.behaviour.project = () => Effect.succeed({ figure: 456, overTrigger: false })
    yield* f.prompt()
    const fresh = yield* meter(f)
    expect(fresh.attached.acfContextFigure?.figure).toBe(456)
    expect(fresh.cached?.figure).toBe(456)
  }),
)
