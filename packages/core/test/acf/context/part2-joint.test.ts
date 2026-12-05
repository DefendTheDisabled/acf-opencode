// CP-ocp-097 Part 2 joint proofs (17.8): the actual Plugin registry and its inventory, the actual runner load and
// manual seams, the actual ContextOwnership resolver and the actual ContextHandover writer/projector, together.
// The configuration scan is NOT re-run here: each Requests value passed to Plugin.activate is the shape that
// test/config/context-inventory.test.ts and test/plugin/supervisor-reload.test.ts prove the actual scan produces
// for the named state. Credential-free: the provider is an in-process HTTP fixture.
import { expect, spyOn, test } from "bun:test"
import { and, eq, sql } from "drizzle-orm"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { HOOK_BUDGETS } from "@opencode/plugin/effect/acf-context"
import type { CommitInput, ContextDomain, LabelTemplate, Projection } from "@opencode/plugin/effect/acf-context"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import { AcfContextTransfer } from "@opencode/schema/acf-context-transfer"
import { Document, Info } from "@opencode/schema/config"
import { Event } from "@opencode/schema/event"
import type { Plugin as PluginSchema } from "@opencode/schema/plugin"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Instance } from "@opencode/core/instance/service"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { EventSequenceTable, EventTable } from "@opencode/core/event/sql"
import { Location } from "@opencode/core/location"
import { Job } from "@opencode/core/job"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import type { Plugin as PluginService } from "@opencode/core/plugin/service"
import { ContextFigure } from "@opencode/core/acf/context/figure"
import { CacheHold } from "@opencode/core/acf/cache-hold/service"
import { CacheHoldSettings } from "@opencode/core/acf/cache-hold/settings"
import { ContextHandover } from "@opencode/core/acf/context/handover"
import { ContextHooks } from "@opencode/core/acf/context/hooks"
import { ContextInventory } from "@opencode/core/acf/context/inventory"
import { ContextMeter } from "@opencode/core/acf/context/meter"
import { ContextOwners } from "@opencode/core/acf/context/owners"
import { ContextOwnership } from "@opencode/core/acf/context/ownership"
import { ContextRelease } from "@opencode/core/acf/context/release"
import { ContextSnapshot } from "@opencode/core/acf/context/snapshot"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextLabelTable } from "@opencode/core/acf/context/tables"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionContext } from "@opencode/core/session/context"
import { SessionExecution } from "@opencode/core/session/execution"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { Snapshot } from "@opencode/core/snapshot"
import { ToolOutput } from "@opencode/core/tool-output"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { handlerLayer } from "../../../../ai/test/lib/http"
import { frames, hour, info as catalogInfo, model, outputs } from "../../fixture/cache-hold"
import { makePluginRunnerTestLayer } from "../../plugin/fixture"
import { advance, drain } from "../../lib/clock"
import { testEffect } from "../../lib/effect"
import { ContextFixture } from "./fixture"
import { equal, fixtureRows, template } from "./suite"

interface RunState {
  model: SessionRunnerModel.Resolved
  requests: unknown[]
  failures: number
  usage?: Record<string, number>
}
class Run extends Context.Service<Run, RunState>()("test/context-part2-joint") {}
const layer = (persist = false) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const run: RunState = { model: model(), requests: [], failures: 0 }
      return makePluginRunnerTestLayer([
        ...(persist ? [Bus.node.replace(Bus.configured({ persist: true }))] : []),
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
              return input.respond(frames("end_turn", run.usage ?? { input_tokens: 123, output_tokens: 1 }), {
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
const it = testEffect(layer())
const takeover = testEffect(layer(true))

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
  readonly labels?: LabelTemplate | null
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
    lifecycle: (): Effect.Effect<void> => Effect.void,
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
            ...(spec.labels === null ? {} : { labels: spec.labels ?? template }),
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
              lifecycle: () => Effect.suspend(() => behaviour.lifecycle()),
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

// ---- §17.54: a foreign owner needs an exact handover, a fresh answer and a current activation -----------------
const TAKEN = "context.takenOver"
const Z = "icm-fork"
const zTemplate = { ...template, open: "<z-id>", close: "</z-id>" }
const settleZ = (f: Fixture, labels: LabelTemplate | null = zTemplate) =>
  f.settle([f.owner({ id: Z, source: FORK, labels })], [Z])
const native = Effect.fn(function* (f: Fixture) {
  yield* f.settle([], [])
  yield* f.prompt()
  return yield* handedOver(f)
})
const takeoverEvents = (f: Fixture) =>
  f.db
    .select()
    .from(EventTable)
    .where(and(eq(EventTable.aggregate_id, f.session.id), eq(EventTable.type, `${TAKEN}.1`)))
    .all()
    .pipe(Effect.orDie)

const beforePublish = Effect.fn(function* (f: Fixture, type: string, enter: () => Effect.Effect<Effect.Effect<void>>) {
  const publish = f.bus.publish
  const traced: Bus.Interface["publish"] = (definition, data, options) =>
    definition.type !== type
      ? publish(definition, data, options)
      : Effect.flatMap(enter(), (release) => publish(definition, data, options).pipe(Effect.ensuring(release)))
  const restore = spyOn(f.bus, "publish").mockImplementation(traced)
  yield* Effect.addFinalizer(() => Effect.sync(() => restore.mockRestore()))
})

takeover.effect("17.54 hands over and takes over in one resolve before the first Z request", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    const domain = f.domains[0]!
    const before = yield* domain.view(id, { presented: false })
    const anchor = (yield* ledger(f)).rows.find((row) => row.message.type === "synthetic")!
    const target = anchor.message.id
    yield* f.db
      .insert(ContextLabelTable)
      .values({ session_id: id, message_id: target, seq: anchor.seq, ordinal: 24 })
      .run()
    expect(
      (yield* domain.commit(id, {
        base: before.revision,
        author: { kind: "operator" },
        records: [{ id: "old-carrier", kind: "carrier", anchor: target, text: "earlier owner's edit" }],
        state: { version: 3, blob: { secretToOwner: "old owner state" } },
      })).ok,
    ).toBe(true)
    const older = (yield* ContextSnapshot.read(f.db, id))!
    expect(older.labels).toHaveLength(1)
    expect(older.commits).toHaveLength(1)
    expect(older.readings.length).toBeGreaterThan(0)
    const ordered: string[] = []
    yield* f.bus.listen((event) =>
      Effect.sync(() => {
        if (event.type === AcfContextEvent.HandedOver.type || event.type === TAKEN) ordered.push(event.type)
      }),
    )
    f.behaviour.owns = () =>
      Effect.gen(function* () {
        const row = yield* f.store.session(id)
        expect(row).toMatchObject({ owner: "icm", handoverID: expect.any(String) })
        ordered.push("Z owns")
        return true
      })
    f.behaviour.project = () =>
      Effect.sync(() => {
        ordered.push("Z project")
        return { figure: 321, overTrigger: false }
      })
    const asks = f.calls.owns
    const requests = f.run.requests.length
    yield* settleZ(f)
    expect(yield* takeoverEvents(f)).toEqual([])
    yield* f.prompt()
    const state = (yield* f.store.session(id))!
    const rows = yield* ledger(f)
    const events = yield* takeoverEvents(f)
    expect(ordered).toEqual([AcfContextEvent.HandedOver.type, "Z owns", TAKEN, "Z project"])
    expect(events).toHaveLength(1)
    expect(events[0]!.data).toMatchObject({
      previousOwner: "icm",
      handoverID: rows.boundaries[0]!.message.id,
      base: rows.boundaries[0]!.seq,
      enrollment: { owner: Z, api: 1, source: Z, template: zTemplate },
    })
    const seq = events[0]!.seq
    expect(seq).toBeGreaterThan(rows.boundaries[0]!.seq)
    expect(state).toMatchObject({
      owner: Z,
      ownerSource: Z,
      template: zTemplate,
      enrolledSeq: seq,
      revision: seq,
      tenureStart: seq,
    })
    expect(state.handoverID).toBeUndefined()
    expect(state.state).toBeUndefined()
    expect(rows.rows.filter((item) => item.message.type === "compaction")).toHaveLength(1)
    expect(f.run.requests).toHaveLength(requests + 1)
    expect(sent(f)).toContain(zTemplate.open)
    expect(sent(f)).toContain("earlier owner's edit") // It is ordinary copied text, not a surviving edit record.
    expect(f.calls.owns).toBe(asks + 1)
    const view = yield* f.domains.at(-1)!.view(id, { presented: false })
    expect(view).toMatchObject({ owner: Z, enrolledSeq: seq, tenureStart: seq })
    expect(view.records).toMatchObject([{ id: "old-carrier", retired: { reason: "released", rev: seq } }])
    const snapshot = (yield* ContextSnapshot.read(f.db, id))!
    expect(snapshot.commits).toEqual(older.commits)
    expect(snapshot.labels).toEqual(older.labels)
    expect(snapshot.readings).toEqual(expect.arrayContaining(older.readings))
    f.behaviour.owns = () => Effect.die("the accepted answer should remain cached")
    yield* f.prompt()
    expect(f.calls.owns).toBe(asks + 1)
    expect(yield* takeoverEvents(f)).toHaveLength(1)
  }),
)

takeover.effect("17.54 a persisted foreign Enrolled remains an ignored v1 event", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const prior = (yield* native(f)).state
    const old = yield* f.bus.publish(AcfContextEvent.Enrolled, {
      sessionID: f.session.id,
      owner: Z,
      api: 1,
      source: Z,
      template: null,
    })
    expect(yield* f.db.select().from(EventTable).where(eq(EventTable.id, old.id)).get()).toMatchObject({
      type: "context.enrolled.1",
      data: { owner: Z },
    })
    expect(yield* f.store.session(f.session.id)).toEqual(prior)
    expect(yield* takeoverEvents(f)).toEqual([])
  }),
)

for (const race of ["activation pending", "revision changed", "handover changed"] as const)
  takeover.effect(`17.54 after Z's positive answer, ${race} aborts the event and every projected change`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const target = (yield* ledger(f)).rows.find((row) => row.message.type === "synthetic")!.message.id
      yield* recordCommit(f, {
        records: [{ id: "still-old", kind: "carrier", anchor: target, text: "must not retire" }],
      })
      yield* f.settle([], [])
      yield* f.prompt()
      // The live edit adds a presented carrier to the handover's ordinary copies.
      const handed = yield* ledger(f)
      expect(handed.boundaries).toHaveLength(1)
      expect(handed.state?.handoverID).toBe(handed.boundaries[0]!.message.id)
      expect(handed.copies.some((row) => marks(row.message)?.copyOf === "ctx_still-old")).toBe(true)
      yield* settleZ(f)
      const id = f.session.id
      const expected = { old: yield* f.store.session(id), crossed: false }
      const records = yield* f.store.records(id)
      expect(records).toHaveLength(1)
      expect(records[0]!.retired).toBeUndefined()
      const announced: string[] = []
      const asks = f.calls.owns
      yield* f.bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === TAKEN) announced.push(event.id)
        }),
      )
      yield* beforePublish(f, TAKEN, () =>
        Effect.gen(function* () {
          if (expected.crossed) return Effect.void
          expected.crossed = true
          expect(f.calls.owns).toBe(asks + 1)
          if (race === "activation pending") {
            const release = yield* f.plugins.hold()
            expect(f.owners.current()?.input.owner).toBe(Z)
            expect(f.plugins.contextInventory?.().complete).toBe(false)
            return release
          }
          if (race === "handover changed") {
            yield* f.db
              .update(SessionMessageTable)
              .set({
                data: sql`json_set(${SessionMessageTable.data}, '$.metadata.acf.handover.owner', 'different-owner')`,
              })
              .where(eq(SessionMessageTable.id, expected.old!.handoverID!))
              .run()
              .pipe(Effect.orDie)
            expect(yield* f.store.session(id)).toEqual(expected.old)
            return Effect.void
          }
          yield* f.bus.publish(AcfContextEvent.Retired, { sessionID: id, ids: [], reason: "content-changed" })
          const changed = (yield* f.store.session(id))!
          expect(changed.revision).toBeGreaterThan(expected.old!.revision)
          expected.old = changed
          return Effect.void
        }),
      )
      yield* f.prompt()
      expect(expected.crossed).toBe(true)
      expect(yield* f.store.session(id)).toEqual(expected.old)
      expect(yield* f.store.records(id)).toEqual(records)
      expect(announced).toEqual([])
      expect(yield* takeoverEvents(f)).toEqual([])
      expect(sent(f)).toContain("must not retire")
      // Releasing the activation hold or retrying the revision conflict does not make the stale positive reusable.
      if (race !== "handover changed") {
        yield* f.prompt()
        expect(f.calls.owns).toBe(asks + 2)
        expect(announced).toHaveLength(1)
        const committed = yield* takeoverEvents(f)
        expect(committed).toHaveLength(1)
        expect(yield* f.store.session(id)).toMatchObject({ owner: Z, tenureStart: committed[0]!.seq })
      }
    }),
  )

takeover.effect("17.54 a delayed native import cannot commit its old base after takeover", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    // A new session has no context row, so a genuine import may get all the way to its durable publish.
    const session = yield* f.sessions.create({ location: f.session.location })
    const id = session.id
    const first = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "earlier author" })
    yield* settleZ(f)
    const entered = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    yield* beforePublish(f, AcfContextEvent.Committed.type, () =>
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(resume)), Effect.as(Effect.void)),
    )
    const imported = yield* f.domains
      .at(-1)!
      .commit(id, {
        base: 0,
        author: { kind: "import", anchor: SessionMessage.ID.fromEvent(first.id) },
        groups: [],
        records: [],
        state: { version: 1, blob: { discarded: true } },
      })
      .pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Effect.raceFirst(
      Deferred.await(entered),
      Fiber.join(imported).pipe(Effect.andThen(Effect.die("import did not reach the real publish seam"))),
    )
    yield* f.bus.publish(AcfContextEvent.Enrolled, { sessionID: id, owner: "icm", api: 1, template, source: "icm" })
    yield* f.sessions.prompt({ sessionID: id, text: "continue", resume: false })
    yield* f.runner.drain({ sessionID: id })
    const won = yield* f.store.session(id)
    yield* Deferred.succeed(resume, undefined)
    expect(won?.owner).toBe(Z)
    expect(won?.handoverID).toBeUndefined()
    expect(yield* Fiber.join(imported)).toEqual({ ok: false, rejected: [{ code: "stale-base" }] })
    expect(yield* f.store.session(id)).toEqual(won)
    expect(yield* f.store.commits(id)).toEqual([])
  }),
)

takeover.effect("17.54 the private durable event replays with no live owner", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const handed = yield* native(f)
    const id = f.session.id
    expect(f.owners.current()).toBeUndefined()
    const seq =
      (yield* f.db.select().from(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, id)).get())!.seq + 1
    const eventID = Event.ID.create()
    yield* f.bus.replay({
      id: eventID,
      aggregateID: id,
      seq,
      type: `${TAKEN}.1`,
      data: {
        sessionID: id,
        previousOwner: "icm",
        handoverID: handed.boundary.message.id,
        base: handed.state!.revision,
        enrollment: { owner: Z, api: 1, source: Z, template: null },
      },
    })
    expect(f.owners.current()).toBeUndefined()
    expect(yield* takeoverEvents(f)).toMatchObject([{ id: eventID, seq }])
    expect(yield* f.store.session(id)).toMatchObject({ owner: Z, enrolledSeq: seq, tenureStart: seq, template: null })
    expect((yield* f.store.session(id))?.handoverID).toBeUndefined()
  }),
)

takeover.effect("17.54 a cached positive cannot take over, while a definite decline is cached", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const handed = yield* native(f)
    yield* settleZ(f)
    f.owners.refresh(handed.state, f.session.id)
    expect((yield* f.owners.decide(f.input, Z))?.answer).toMatchObject({ _tag: "Some", value: true })
    const asks = f.calls.owns
    f.behaviour.owns = () => Effect.succeed(false)
    yield* f.prompt()
    expect(f.calls.owns).toBe(asks + 1)
    yield* f.prompt()
    expect(f.calls.owns).toBe(asks + 1)
    expect(yield* f.store.session(f.session.id)).toEqual(handed.state)
    expect(yield* takeoverEvents(f)).toEqual([])
    nativeRequest(f)
  }),
)

for (const result of ["throw", "timeout"] as const)
  takeover.effect(`17.54 Z's ${result} leaves the exact native owner row, then a fresh call may take it`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const handed = yield* native(f)
      const id = f.session.id
      yield* settleZ(f)
      const entered = yield* Deferred.make<void>()
      const answer = Promise.withResolvers<boolean>()
      f.behaviour.owns = () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(result === "throw" ? Effect.die("candidate threw") : Effect.promise(() => answer.promise)),
        )
      const asks = f.calls.owns
      const attempt = yield* f.prompt().pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Effect.raceFirst(
        Deferred.await(entered),
        Fiber.join(attempt).pipe(Effect.andThen(Effect.die("candidate was never called"))),
      )
      if (result === "timeout") yield* TestClock.adjust(HOOK_BUDGETS.owns + 1)
      yield* Fiber.join(attempt)
      expect(f.calls.owns).toBe(asks + 1)
      expect(yield* f.store.session(id)).toEqual(handed.state)
      expect(yield* takeoverEvents(f)).toEqual([])
      nativeRequest(f)
      answer.resolve(true)
      yield* Effect.yieldNow
      expect(yield* takeoverEvents(f)).toEqual([])
      f.behaviour.owns = () => Effect.succeed(true)
      yield* f.prompt()
      expect(f.calls.owns).toBe(asks + 2)
      expect(yield* takeoverEvents(f)).toHaveLength(1)
    }),
  )

for (const path of ["first enrollment", "same-owner return", "foreign takeover"] as const)
  takeover.effect(`Q-AR and 17.54: the same late synchronous true on ${path}`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const session =
        path === "first enrollment" ? yield* f.sessions.create({ location: f.session.location }) : f.session
      const handed = path === "first enrollment" ? undefined : yield* native(f)
      const candidate = path === "foreign takeover" ? Z : "icm"
      yield* f.settle([f.owner({ id: candidate, revision: "2", source: candidate === Z ? FORK : ICM })], [candidate])
      const clock = { now: 0 }
      const perf = spyOn(globalThis.performance, "now").mockImplementation(() => clock.now)
      yield* Effect.addFinalizer(() => Effect.sync(() => perf.mockRestore()))
      f.behaviour.owns = () =>
        Effect.sync(() => {
          clock.now += HOOK_BUDGETS.owns + 5
          return true
        })
      const asks = f.calls.owns
      yield* f.sessions.prompt({ sessionID: session.id, text: "continue", resume: false })
      yield* f.runner.drain({ sessionID: session.id })
      expect(f.calls.owns).toBe(asks + 1)
      expect(clock.now).toBeGreaterThan(HOOK_BUDGETS.owns)
      const actual = (yield* f.store.session(session.id))!
      expect(actual.owner).toBe("icm")
      expect(Object.hasOwn(actual, "tenureStart")).toBe(false)
      if (path === "foreign takeover") expect(actual).toEqual(handed!.state!)
      else {
        expect(actual.handoverID).toBeUndefined()
        if (handed) expect(actual.enrolledSeq).toBeGreaterThan(handed.state!.enrolledSeq)
      }
      expect(yield* takeoverEvents(f)).toEqual([])
    }),
  )

takeover.effect("17.54 a gated row cannot take over without a handover", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const before = yield* f.store.session(f.session.id)
    const asks = f.calls.owns
    yield* f.settle([f.owner({ id: Z, source: FORK })], ["icm", Z])
    yield* f.prompt()
    expect(f.calls.owns).toBe(asks)
    expect((yield* held(f)).state).toEqual(before)
    expect(yield* takeoverEvents(f)).toEqual([])
  }),
)

takeover.effect("17.54 a runner retry with a reused assistant stays native; the next fresh load takes over", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const handed = yield* native(f)
    f.run.failures = 1
    const scheduled = yield* Queue.unbounded<number>()
    yield* f.bus.subscribe(SessionEvent.RetryScheduled).pipe(
      Stream.runForEach((event) => Queue.offer(scheduled, event.data.at)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const active = yield* f.prompt().pipe(Effect.forkScoped)
    const at = yield* Effect.raceFirst(
      Queue.take(scheduled),
      Fiber.join(active).pipe(Effect.andThen(Effect.die("runner ended before a retry was scheduled"))),
    )
    yield* settleZ(f)
    const asks = f.calls.owns
    yield* TestClock.setTime(at)
    yield* Fiber.join(active)
    nativeRequest(f)
    expect(f.calls.owns).toBe(asks)
    expect(yield* f.store.session(f.session.id)).toEqual(handed.state)
    expect(yield* takeoverEvents(f)).toEqual([])
    yield* f.prompt()
    expect(f.calls.owns).toBe(asks + 1)
    expect(yield* takeoverEvents(f)).toHaveLength(1)
  }),
)

for (const kind of ["provider-native checkpoint", "copy", "another owner's mark"] as const)
  takeover.effect(`17.54 refuses ${kind} as the handover pointer after a real import`, () =>
    Effect.gen(function* () {
      const f = yield* setup()
      const handed = yield* native(f)
      const id = f.session.id
      const boundary = handed.boundary.message
      if (boundary.type !== "compaction" || boundary.status !== "completed")
        throw new Error("not a compaction boundary")
      const transfer = yield* SessionTransfer.Service
      const input = yield* transfer.export({ sessionID: id })
      const copyOf = handed.rows.find((row) => row.message.type === "synthetic")!.message.id
      const codec = Schema.fromJsonString(SessionTransfer.Data)
      const data = Schema.decodeUnknownSync(codec)(
        Schema.encodeSync(codec)({
          ...input,
          messages: input.messages.map((message) =>
            message.id !== boundary.id
              ? message
              : {
                  ...boundary,
                  ...(kind === "provider-native checkpoint" ? { native: { messages: [] } } : {}),
                  metadata: {
                    ...boundary.metadata,
                    acf: {
                      handover: { owner: kind === "another owner's mark" ? "different-owner" : "icm" },
                      ...(kind === "copy" ? { copyOf } : {}),
                    },
                  },
                },
          ),
        }),
      )
      yield* f.sessions.remove(id)
      yield* transfer.import({ data, location: input.info.location })
      const old = yield* f.store.session(id)
      expect(old?.handoverID).toBe(boundary.id)
      yield* settleZ(f)
      const asks = f.calls.owns
      yield* f.prompt()
      expect(f.calls.owns).toBe(asks)
      expect(yield* f.store.session(id)).toEqual(old)
      expect(yield* takeoverEvents(f)).toEqual([])
    }),
  )

takeover.effect("17.54 the transfer wire remains v1 without tenure and carries v2 after a real takeover", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    const handed = yield* native(f)
    const transfer = yield* SessionTransfer.Service
    const codec = Schema.fromJsonString(SessionTransfer.Data)
    const roundtrip = (value: SessionTransfer.Data) => {
      const wire = Schema.encodeSync(codec)(value)
      return { wire, data: Schema.decodeUnknownSync(codec)(wire) }
    }
    const v1 = roundtrip(yield* transfer.export({ sessionID: id }))
    expect(v1.data.acfContext!.version).toBe(1)
    expect(v1.wire).not.toContain('"tenure_seq"')
    expect(v1.data.acfContext!.session.handover_id).toBe(handed.boundary.message.id)
    yield* f.sessions.remove(id)
    yield* transfer.import({ data: v1.data, location: f.session.location })
    equal(yield* ContextSnapshot.read(f.db, id), v1.data.acfContext, "v1 handover round trip")
    yield* settleZ(f)
    yield* f.prompt()
    const seq = (yield* takeoverEvents(f))[0]?.seq
    const v2 = roundtrip(yield* transfer.export({ sessionID: id }))
    expect(v2.data.acfContext).toMatchObject({
      version: 2,
      session: { owner: Z, enrolled_seq: seq, tenure_seq: seq, handover_id: null },
    })
    expect(v2.wire).toContain('"tenure_seq"')
    expect(roundtrip(yield* transfer.export({ sessionID: id, sanitize: true })).data.acfContext).toBeUndefined()
    yield* f.sessions.remove(id)
    yield* transfer.import({ data: v2.data, location: f.session.location })
    equal(yield* ContextSnapshot.read(f.db, id), v2.data.acfContext, "v2 takeover round trip")
    expect(yield* f.store.session(id)).toMatchObject({ owner: Z, tenureStart: seq })
  }),
)

test("17.54 the v2 transfer codec discriminates on the wire version alone", () => {
  const decode = Schema.decodeUnknownSync(AcfContextTransfer.Snapshot)
  const v1 = decode({
    version: 1,
    session: {
      owner: Z,
      owner_source: Z,
      schema_version: 1,
      api_version: 1,
      revision: 2,
      state_version: null,
      state: null,
      template: null,
      handover_id: null,
      released_seq: null,
      enrolled_seq: 4,
      fork_parent: null,
      fork_through: null,
    },
    seqs: [],
    records: [],
    commits: [],
    readings: [],
    labels: [],
  })
  expect(v1.version).toBe(1)
  expect(Object.hasOwn(v1.session, "tenure_seq")).toBe(false)
  const v2 = { ...v1, version: 2, session: { ...v1.session, tenure_seq: 4 } }
  expect(decode(v2)).toMatchObject({ version: 2, session: { tenure_seq: 4 } })
  expect(() => decode({ ...v2, version: 3 })).toThrow()
})

takeover.effect("17.54 v2 import fences tenure against enrolled_seq, not revision or the last message", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    const transfer = yield* SessionTransfer.Service
    yield* settleZ(f)
    yield* f.prompt()
    const boundary = (yield* ledger(f)).boundaries[0]!.message.id
    const child = yield* f.sessions.fork({ sessionID: id, before: boundary })
    const source = yield* transfer.export({ sessionID: child.id })
    const snapshot = source.acfContext!
    const tenure = snapshot.session.enrolled_seq
    expect(snapshot.version).toBe(2)
    expect(snapshot.session.tenure_seq).toBe(tenure)
    expect(snapshot.session.revision).toBeLessThan(tenure)
    expect(Math.max(...snapshot.seqs.map((row) => row.seq))).toBeLessThan(tenure)
    yield* f.sessions.remove(child.id)
    for (const patch of [{ owner: null }, { tenure_seq: undefined }, { tenure_seq: 0 }, { tenure_seq: tenure + 1 }]) {
      const error = yield* transfer
        .import({
          data: { ...source, acfContext: { ...snapshot, session: { ...snapshot.session, ...patch } } },
          location: child.location,
        })
        .pipe(Effect.flip)
      expect(error._tag).toBe("ContextTransfer.InvalidContext")
      expect(yield* f.store.session(child.id)).toBeUndefined()
    }
    yield* transfer.import({ data: source, location: child.location })
    expect(yield* f.store.session(child.id)).toMatchObject({ owner: Z, tenureStart: tenure })
    const next = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: child.id, text: "after imported fork" })
    expect(next.durable.seq).toBeGreaterThan(tenure)
  }),
)

takeover.effect("17.54 ensure adds just a nullable tenure column to the exact prior table and preserves its rows", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    const columns = f.db.all<{ name: string }>(sql`PRAGMA table_info(_acf_context_session)`).pipe(Effect.orDie)
    if ((yield* columns).some((column) => column.name === "tenure_seq"))
      yield* f.db.run(sql`ALTER TABLE _acf_context_session DROP COLUMN tenure_seq`).pipe(Effect.orDie)
    const old = yield* columns
    expect(old.map((column) => column.name)).toEqual([
      "session_id",
      "owner",
      "owner_source",
      "handover_id",
      "schema_version",
      "api_version",
      "revision",
      "state_version",
      "state",
      "template",
      "released_seq",
      "enrolled_seq",
      "fork_parent",
      "fork_through",
    ])
    const root = f.db
      .get<{ rootpage: number }>(sql`SELECT rootpage FROM sqlite_schema WHERE name='_acf_context_session'`)
      .pipe(Effect.orDie)
    const region = yield* root
    const read = f.db
      .get<Record<string, unknown>>(sql`SELECT * FROM _acf_context_session WHERE session_id=${id}`)
      .pipe(Effect.orDie)
    const row = yield* read
    expect(row).toMatchObject({ session_id: id, owner: "icm" })
    yield* ContextStore.ensure(f.db)
    yield* ContextStore.ensure(f.db)
    const current = yield* columns
    expect(current.slice(0, -1)).toEqual(old)
    expect(current.at(-1)).toMatchObject({ name: "tenure_seq", type: "INTEGER", notnull: 0, dflt_value: null })
    expect(yield* root).toEqual(region)
    expect(yield* read).toEqual({ ...row, tenure_seq: null })
  }),
)

const recordCommit = Effect.fn(function* (
  f: Fixture,
  changes: Omit<CommitInput, "base" | "author">,
  id = f.session.id,
) {
  const state = (yield* f.store.session(id))!
  const result = yield* f.domains.at(-1)!.commit(id, { ...changes, base: state.revision, author: { kind: "operator" } })
  expect(result).toMatchObject({ ok: true })
  if (!result.ok) throw new Error("record setup did not commit")
  return result
})

takeover.effect("17.54 pre-tenure records keep their IDs and foreign record-level authorization", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    const anchor = (yield* ledger(f)).rows.find((row) => row.message.type === "synthetic")!.message.id
    yield* recordCommit(f, { records: [{ id: "previous-edit", kind: "carrier", anchor, text: "earlier edit" }] })
    yield* settleZ(f)
    yield* f.prompt()
    const state = (yield* f.store.session(id))!
    const records = yield* f.store.records(id)
    expect(state.owner).toBe(Z)
    expect(records).toMatchObject([{ id: "previous-edit", retired: { reason: "released" } }])
    const domain = f.domains.at(-1)!
    const commit = (changes: Omit<CommitInput, "base" | "author">) =>
      domain.commit(id, { ...changes, base: state.revision, author: { kind: "operator" } })
    const newEdit = { id: "new-edit", kind: "carrier", anchor, text: "new edit" } as const
    const reject = { ok: false, rejected: [{ code: "not-owner", record: "previous-edit" }] } as const
    expect(yield* commit({ records: [], retire: ["previous-edit"] })).toEqual(reject)
    expect(yield* commit({ records: [newEdit], supersede: [{ by: newEdit.id, ids: ["previous-edit"] }] })).toEqual(
      reject,
    )
    expect(yield* commit({ records: [{ ...newEdit, id: "previous-edit" }] })).toEqual({
      ok: false,
      rejected: [{ code: "duplicate-id", record: "previous-edit" }],
    })
    expect(yield* f.store.session(id)).toEqual(state)
    expect(yield* f.store.records(id)).toEqual(records)
    expect((yield* commit({ records: [newEdit] })).ok).toBe(true)
  }),
)

takeover.effect("17.54 seals owner and closure retirement through a fork and rewind before the retiring author", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    const target = (yield* ledger(f)).rows.find((row) => row.message.type === "synthetic")!.message.id
    yield* recordCommit(f, {
      records: [
        { id: "first", kind: "carrier", anchor: target, text: "root" },
        { id: "consumer", kind: "carrier", anchor: target, text: "closure" },
      ],
      supersede: [{ by: "consumer", ids: ["first"] }],
    })
    const retiring = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "retiring author" })
    const retirement = yield* recordCommit(f, { records: [], retire: ["first"] })
    expect((yield* f.store.commits(id)).find((item) => item.revision === retirement.revision)?.authorMessageID).toBe(
      SessionMessage.ID.fromEvent(retiring.id),
    )
    expect((yield* f.store.records(id)).map((r) => [r.id, r.retired?.reason])).toEqual([
      ["first", "owner"],
      ["consumer", "closure"],
    ])
    yield* settleZ(f)
    yield* f.prompt()
    const seq = (yield* takeoverEvents(f))[0]!.seq
    const day = SessionMessage.ID.fromEvent(retiring.id)
    const child = yield* f.sessions.fork({ sessionID: id, before: day })
    yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: id, to: day })
    for (const sessionID of [id, child.id]) {
      const saved = yield* f.store.session(sessionID)
      expect(saved).toMatchObject({ owner: Z, tenureStart: seq })
      expect(saved?.handoverID).toBeUndefined()
      expect((yield* f.store.records(sessionID)).map((r) => [r.id, r.retired])).toEqual([
        ["first", { rev: seq, reason: "released" }],
        ["consumer", { rev: seq, reason: "released" }],
      ])
      expect((yield* f.store.commits(sessionID)).map((c) => c.revision)).not.toContain(retirement.revision)
    }
  }),
)

takeover.effect("17.54 pre-, in- and post-unit forks carry the proper owner and non-rewound tenure", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    const handed = yield* native(f)
    const before = handed.boundary.message.id
    const inside = handed.copies[0]!.message.id
    const after = handed.rows.find((row) => row.seq > handed.copies.at(-1)!.seq)!.message.id
    const fork = Effect.fn(function* (target: SessionMessage.ID, type: "through" | "before") {
      const child = Session.ID.create()
      yield* f.bus.publish(SessionEvent.Forked, {
        sessionID: child,
        parentID: id,
        boundary: { type, messageID: target },
      })
      return { id: child }
    })
    const old = [yield* fork(before, "before"), yield* fork(inside, "through"), yield* fork(after, "through")]
    for (const [i, child] of old.entries()) {
      const state = yield* f.store.session(child.id)
      expect(state?.owner).toBe("icm")
      expect(Object.hasOwn(state!, "tenureStart")).toBe(false)
      const messages = yield* f.sessions.messages({ sessionID: child.id, order: "asc" })
      const boundary = messages.find((message) => marks(message)?.handover?.owner === "icm")
      expect(state?.handoverID).toBe(boundary?.id)
      expect(boundary !== undefined).toBe(i !== 0)
      if (boundary) expect(boundary.id).not.toBe(before)
    }
    yield* settleZ(f)
    yield* f.prompt()
    const seq = (yield* takeoverEvents(f))[0]!.seq
    for (const [i, target] of [before, inside, after].entries()) {
      const child = yield* fork(target, i === 0 ? "before" : "through")
      const state = yield* f.store.session(child.id)
      expect(state).toMatchObject({ owner: Z, tenureStart: seq, enrolledSeq: seq })
      expect(state?.handoverID).toBeUndefined()
      const messages = yield* f.sessions.messages({ sessionID: child.id, order: "asc" })
      expect(messages.some((message) => marks(message)?.handover?.owner === "icm")).toBe(i !== 0)
      expect(state!.revision).toBeLessThan(seq)
      const appended = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: child.id, text: "fork continuation" })
      expect(appended.durable.seq).toBeGreaterThan(seq)
    }
    yield* f.sessions.prompt({ sessionID: old[1]!.id, text: "independent child takeover", resume: false })
    yield* f.runner.drain({ sessionID: old[1]!.id })
    expect(yield* f.store.session(old[1]!.id)).toMatchObject({ owner: Z, tenureStart: expect.any(Number) })
    expect(yield* f.store.session(id)).toMatchObject({ owner: Z, tenureStart: seq })
  }),
)

// Shape the graph with real commits over three settled positions. The only connection between the edited root
// and the live downstream carrier is the old bridge, not a hash change or another omit over the downstream row.
const bridge = Effect.fn(function* (f: Fixture) {
  const id = f.session.id
  const c = yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "untouched downstream target" })
  const b = fixtureRows().find((row) => row.message.id === "msg_text")!
  if (b.message.type !== "assistant") throw new Error("bridge requires a settled assistant")
  const middle = { ...b, seq: c.durable.seq + 1, message: b.message }
  yield* ContextFixture.rows(id, [middle])
  yield* f.bus.publish(SessionEvent.Synthetic, { sessionID: id, text: "bridge author" })
  yield* recordCommit(f, {
    records: [
      { id: "old-bridge", kind: "carrier", anchor: middle.message.id, text: "old carrier" },
      { id: "old-omit", kind: "omit", intervals: [{ lo: c.durable.seq, hi: c.durable.seq }], unit: "old-bridge" },
    ],
  })
  const change = (text: string) =>
    f.bus.publish(SessionEvent.MessageContentUpdated, {
      sessionID: id,
      messageID: middle.message.id,
      content: [{ type: "text", text }],
    })
  return { downstream: SessionMessage.ID.fromEvent(c.id), middle, change }
})

for (const reason of ["released", "content-changed"] as const)
  for (const different of [false, true])
    for (const walk of ["content change", "explicit retire"] as const) {
      // Only the opposing legacy control needs a preexisting released stamp from a retired producer.
      takeover.effect(`17.54 ${walk}: ${different ? "pre-tenure" : "same-tenure"} ${reason} bridge`, () =>
        Effect.gen(function* () {
          const f = yield* setup()
          const id = f.session.id
          const b = yield* bridge(f)
          if (reason === "content-changed") yield* b.change("first real edit retires the old unit")
          if (!different && reason === "released")
            yield* f.bus.publish(AcfContextEvent.Retired, {
              sessionID: id,
              ids: ["old-bridge", "old-omit"],
              reason: "released",
            })
          if (different) {
            yield* settleZ(f)
            yield* f.prompt()
            const first = (yield* takeoverEvents(f))[0]!
            expect(yield* f.store.session(id)).toMatchObject({ owner: Z, tenureStart: first.seq })
            if (walk === "explicit retire") {
              // Both records have the same owner ID again, but are from different tenures.
              yield* f.settle([f.owner({ revision: "2" })], ["icm"])
              yield* f.prompt()
              const events = (yield* takeoverEvents(f)).toSorted((a, b) => a.seq - b.seq)
              expect(events).toHaveLength(2)
              expect(events[1]!.seq).toBeGreaterThan(first.seq)
              expect(yield* f.store.session(id)).toMatchObject({
                owner: "icm",
                tenureStart: events[1]!.seq,
                enrolledSeq: events[1]!.seq,
              })
            }
            const head = (yield* ledger(f)).boundaries[0]!.message.id
            yield* f.bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: id, to: head })
          }
          const old = (yield* f.store.records(id)).find((entry) => entry.id === "old-bridge")!
          expect(old.retired?.reason).toBe(reason)
          yield* recordCommit(f, {
            records: [
              { id: "root", kind: "omit", intervals: [{ lo: b.middle.seq, hi: b.middle.seq }] },
              { id: "untouched", kind: "carrier", anchor: b.downstream, text: "new carrier" },
            ],
            ...(walk === "explicit retire" ? { supersede: [{ by: "untouched", ids: ["old-bridge"] }] } : {}),
          })
          const before = (yield* f.store.records(id)).find((entry) => entry.id === "untouched")!
          expect(before).toMatchObject({ targets: [b.downstream], masked: false })
          expect(before.retired).toBeUndefined()
          const state = (yield* f.store.session(id))!
          if (different) {
            expect(old.createdSeq).toBeLessThan(state.tenureStart!)
            expect(before.createdSeq).toBeGreaterThan(state.tenureStart!)
            expect(before.anchorSeq).toBeLessThan(state.tenureStart!)
          } else expect(Object.hasOwn(state, "tenureStart")).toBe(false)
          if (walk === "content change") yield* b.change("second real edit hits the new root only")
          else yield* recordCommit(f, { records: [], retire: ["root"] })
          const rows = yield* f.store.records(id)
          expect(rows.find((entry) => entry.id === "root")?.retired?.reason).toBe(
            walk === "explicit retire" ? "owner" : "content-changed",
          )
          expect(rows.find((entry) => entry.id === "old-bridge")?.retired).toEqual(old.retired)
          expect(rows.find((entry) => entry.id === "untouched")?.retired?.reason).toBe(
            different ? undefined : walk === "explicit retire" ? "closure" : "content-changed",
          )
        }),
      )
    }

takeover.effect("17.54 null template and fresh runtime after a manual takeover refusal", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    const hooks = yield* ContextHooks.Service
    const live = yield* ledger(f)
    // A failure before Y's handover really leaves work for the Location's reconciler.
    yield* hooks.call(live.state!, "lifecycle", () => Effect.die("old reconciliation"))
    expect(
      yield* f.handover(id, {
        owner: "icm",
        revision: live.state!.revision,
        newestSeq: live.rows.at(-1)!.seq,
        check: Effect.succeed(true),
      }),
    ).toBe("handed-over")
    yield* settleZ(f, null)
    const figures = yield* ContextFigure.Service
    yield* figures.set(id, { figure: 12, limit: 80, status: "failing" })
    f.owners.failed(id, "project")
    f.owners.failed(id, "project")
    f.owners.unavailable(id, "old reason")
    expect(f.owners.noticeMark(id, { status: "failing", reason: "old reason", mark: 1 })).toBe(1)
    const requests = f.run.requests.length
    const called = f.calls.owns
    const reconciled: string[] = []
    f.behaviour.lifecycle = () => Effect.sync(() => void reconciled.push("unexpected"))
    yield* f.sessions.compact({ sessionID: id })
    yield* f.runner.drain({ sessionID: id })
    const row = (yield* f.store.session(id))!
    expect(row).toMatchObject({ owner: Z, template: null, tenureStart: expect.any(Number) })
    expect(row.handoverID).toBeUndefined()
    expect(yield* takeoverEvents(f)).toHaveLength(1)
    expect(f.calls.owns).toBe(called + 1)
    expect(f.owners.status(row)).toBe("active")
    expect(f.owners.reason(id)).toBeUndefined()
    expect(f.owners.noticeMark(id, { status: "failing", reason: "old reason", mark: 2 })).toBe(2)
    expect(figures.get(id)).toBeUndefined()
    yield* hooks.reconcile(row)
    expect(reconciled).toEqual([])
    expect(f.run.requests).toHaveLength(requests)
    expect((yield* ledger(f)).rows.findLast((item) => item.message.type === "compaction")?.message).toMatchObject({
      status: "failed",
      error: { type: "context-managed" },
    })
  }),
)

takeover.effect("17.54 a same-owner return advances enrollment, not an existing tenure", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    yield* settleZ(f)
    yield* f.prompt()
    const original = (yield* takeoverEvents(f))[0]!.seq
    yield* recordCommit(f, { state: { version: 1, blob: { retained: true } }, records: [] })
    f.behaviour.owns = () => Effect.succeed(false)
    yield* f.settle([f.owner({ id: Z, source: FORK, revision: "2", labels: zTemplate })], [Z])
    yield* f.prompt()
    expect((yield* f.store.session(id))?.handoverID).toBeDefined()
    f.behaviour.owns = () => Effect.succeed(true)
    yield* f.settle([f.owner({ id: Z, source: FORK, revision: "3", labels: null })], [Z])
    yield* f.prompt()
    const returned = (yield* f.store.session(id))!
    expect(returned).toMatchObject({
      owner: Z,
      template: zTemplate,
      tenureStart: original,
      state: { blob: { retained: true } },
    })
    expect(returned.enrolledSeq).toBeGreaterThan(original)
    expect(returned.handoverID).toBeUndefined()
    expect(yield* takeoverEvents(f)).toHaveLength(1)
  }),
)

takeover.effect("17.54 an armed native hold survives takeover until manual Compaction.Started refuses", () =>
  Effect.gen(function* () {
    const f = yield* setup()
    const id = f.session.id
    const handed = yield* native(f)
    const holds = yield* CacheHold.Service
    f.run.usage = { input_tokens: 12, cache_read_input_tokens: 120, cache_creation_input_tokens: 0 }
    // Apply the actual policy at the hold rather than also triggering a separate plugin reload via Config.Updated.
    yield* holds.configure(
      CacheHoldSettings.resolve([new Document({ type: "document", info: new Info({ cache_hold: { enabled: true } }) })])
        .policy,
    )
    yield* TestClock.adjust(0)
    yield* (yield* PluginHooks.Service).register("session", "context", (event) =>
      Effect.sync(() => void (event.options.cacheControl = hour)),
    )
    const child = yield* f.sessions.create({ parentID: id, title: "wait remains active" })
    const release = yield* Deferred.make<string>()
    yield* Effect.addFinalizer(() => Deferred.succeed(release, "fixture finished").pipe(Effect.asVoid))
    yield* (yield* Job.Service).start({
      id: "context-owner-takeover-hold",
      type: "subagent",
      run: Deferred.await(release),
      recovery: {
        kind: "subagent",
        parentSessionID: id,
        childSessionID: child.id,
        agent: "build",
        description: "fixture",
      },
    })
    yield* f.prompt()
    const capture = holds.get(id)
    const epoch = holds.epoch(id)!
    expect(capture).toMatchObject({ expected: 120, lifetime: 3_600_000, interval: 3_000_000, epoch })
    expect(holds.stats().captures).toBe(1)
    expect(holds.wait(id)).toMatchObject({ holds: 0, stopped: false })
    yield* settleZ(f)
    expect(holds.get(id)).toBe(capture)
    expect(holds.epoch(id)).toBe(epoch)
    expect(yield* f.store.session(id)).toEqual(handed.state)
    const acquisitions = spyOn(holds, "acquire")
    yield* Effect.addFinalizer(() => Effect.sync(() => acquisitions.mockRestore()))
    const events: string[] = []
    const whileTaking: [CacheHold.Capture | undefined, number | undefined][] = []
    yield* f.bus.listen((event) =>
      Effect.sync(() => {
        if (event.type === TAKEN) {
          events.push(event.type)
          whileTaking.push([holds.get(id), holds.epoch(id)])
        }
        if (event.type === SessionEvent.Compaction.Started.type || event.type === SessionEvent.Compaction.Failed.type)
          events.push(event.type)
      }),
    )
    const requests = f.run.requests.length
    const asks = f.calls.owns
    yield* f.sessions.compact({ sessionID: id })
    yield* f.runner.drain({ sessionID: id })
    yield* TestClock.adjust(0)
    expect(events).toEqual([TAKEN, SessionEvent.Compaction.Started.type, SessionEvent.Compaction.Failed.type])
    expect(whileTaking).toEqual([[capture, epoch]])
    expect(holds.get(id)).toBeUndefined()
    expect(holds.epoch(id)).toBe(epoch + 1)
    expect(holds.wait(id)).toBeDefined() // endTurn cannot mask a missed Started invalidation.
    expect(acquisitions).not.toHaveBeenCalled()
    expect(f.run.requests).toHaveLength(requests)
    expect(f.calls.owns).toBe(asks + 1)
    expect((yield* ledger(f)).rows.findLast((row) => row.message.type === "compaction")?.message).toMatchObject({
      status: "failed",
      error: { type: "context-managed" },
    })
  }),
)
