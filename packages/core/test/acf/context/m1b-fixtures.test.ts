import { expect } from "bun:test"
import { Effect } from "effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AcfContextEvent } from "@opencode/schema/acf-context-event"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Boundary, CommitInput, SeqInterval, ViewOptions } from "@opencode/plugin/effect/acf-context"
import { ContextStore } from "@opencode/core/acf/context/store"
import { ContextView } from "@opencode/core/acf/context/view"
import { ContextOrdinals } from "@opencode/core/acf/context/ordinals"
import { SessionHistory } from "@opencode/core/session/history"
import { testEffect } from "../../lib/effect"
import { equal, fixtureRows, match, summarize, template } from "./suite"
import { append, graph, project, read, seed } from "./real-fixture"
import { convert, render } from "./a1"
import fixtures from "./fixtures.json"
import audit from "./audit-fixtures.json"
import consumer from "./consumer-fixtures.json"
import reaudit from "./reaudit-fixtures.json"

const it = testEffect(graph)
const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("test") })
interface Step {
  readonly op: string
  readonly id?: string
  readonly input?: unknown
  readonly expect?: unknown
  readonly expectCodes?: readonly string[]
  readonly ids?: readonly string[]
  readonly boundary?: Boundary
  readonly population?: SeqInterval
  readonly presented?: boolean
  readonly bodies?: boolean
  readonly since?: number
}
interface Fixture {
  readonly name: string
  readonly slice: string
  readonly rows: readonly string[]
  readonly steps: readonly Step[]
}
const cases: readonly Fixture[] = [
  ...fixtures.cases,
  ...audit.cases,
  ...consumer.cases,
  ...reaudit.cases,
] as readonly Fixture[]

// C0's hash-pinned Harness.present is synchronous. This async data driver leaves it and every fixture byte intact.
// It proves the real loader/Store/projector/converter slice, not commit-service execution or M2 hooks.
for (const fixture of cases.filter((fixture) => fixture.slice === "M1b")) {
  const external = fixture.steps.findIndex(
    (step) => step.op === "fork" || step.op === "revert" || step.op === "preRender",
  )
  const steps = external === -1 ? fixture.steps : fixture.steps.slice(0, external)
  if (external !== -1)
    it.effect.skip(`A1 external boundary: ${fixture.name} (${fixture.steps[external]!.op})`, Effect.void)
  if (!steps.length) continue
  it.effect(`A1 real Core: ${fixture.name}${external === -1 ? "" : " (M1b prefix only)"}`, () =>
    Effect.gen(function* () {
      const host = yield* seed(
        fixtureRows().filter((row) => fixture.rows.includes("*") || fixture.rows.includes(row.message.id)),
      )
      yield* host.bus.publish(AcfContextEvent.Enrolled, { sessionID: host.sessionID, owner: "icm", api: 1, template })
      for (const [index, step] of steps.entries()) {
        const name = `${fixture.name}/${index}:${step.op}`
        if (step.op === "commit") {
          const checked = yield* project(host, step.input as Omit<CommitInput, "base">)
          const result = checked.rejected.length
            ? { ok: false, rejected: checked.rejected }
            : {
                ok: true,
                revision: (yield* ContextStore.session(host.db, host.sessionID))!.revision,
                normalized: checked.normalized,
                closure: checked.closure,
              }
          if (step.expectCodes)
            equal(
              checked.rejected.map((rejection) => rejection.code),
              step.expectCodes,
              name,
            )
          if (step.expect !== undefined) match(result, step.expect, name)
          continue
        }
        if (step.op === "restart") {
          // There is no context-body cache: every subsequent method reconstructs its inputs with fresh Store reads.
          expect(yield* ContextStore.session(host.db, host.sessionID)).toBeDefined()
          continue
        }
        if (step.op === "append") {
          const row = fixtureRows().find((row) => row.message.id === step.id)
          if (!row) throw new Error(`${name}: unknown fixture row ${step.id}`)
          yield* append(host, row)
          continue
        }
        if (step.op === "view") {
          const options = {
            presented: step.presented ?? false,
            boundary: step.boundary,
            bodies: step.bodies,
            since: step.since,
          } as ViewOptions
          const view = yield* ContextView.view(host.db, host.sessionID, options)
          match(
            step.ids ? { ...view, records: view.records.filter((record) => step.ids!.includes(record.id)) } : view,
            step.expect,
            name,
          )
          continue
        }
        if (step.op === "bodies") {
          const bodies = yield* ContextView.bodies(
            host.db,
            host.sessionID,
            step.ids as readonly SessionMessage.ID[] | undefined,
            step.presented ? { presented: true, boundary: step.boundary! } : { presented: false },
          )
          match(bodies.map(summarize), step.expect, name)
          continue
        }
        if (step.op === "prepared") {
          // M1b's load-fact projection only; no prepared hook, reading binding, floor or runner attempt is simulated.
          const boundary = step.boundary ?? model
          const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, boundary)
          const facts = loaded.presentation
          if (!facts) throw new Error(`${name}: fixture needs an enrolled load`)
          match({ population: facts.population, intervals: facts.intervals, boundary }, step.expect, name)
          continue
        }
        if (step.op !== "present") throw new Error(`${name}: unsupported in the M1b data driver`)
        const state = (yield* ContextStore.session(host.db, host.sessionID))!
        const raw = yield* read(host)
        const result =
          step.boundary === undefined
            ? yield* Effect.gen(function* () {
                const records = (yield* ContextStore.records(host.db, host.sessionID, { bodies: true })).map(
                  (record) => record.entry!,
                )
                return render({
                  rows: raw,
                  records,
                  template: state.template,
                  model,
                  ordinals: yield* ContextOrdinals.resolve(
                    host.db,
                    host.sessionID,
                    raw.map((row) => ({ id: row.message.id, seq: row.seq, type: row.message.type })),
                    { intervals: [{ lo: 0, hi: raw.at(-1)?.seq ?? 0 }] },
                  ),
                  options: step.population ? { population: step.population } : {},
                })
              })
            : yield* Effect.gen(function* () {
                const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.sessionID, step.boundary!)
                if (!loaded.presentation) throw new Error(`${name}: fixture needs an enrolled load`)
                return {
                  rows: loaded.entries,
                  labels: loaded.presentation.labels,
                  ...convert({
                    rows: loaded.entries,
                    labels: loaded.presentation.labels,
                    items: loaded.presentation.items,
                    model: typeof step.boundary === "object" ? step.boundary : model,
                  }),
                }
              })
        match(
          {
            rows: result.rows
              .filter((row) => !step.ids || step.ids.includes(row.message.id))
              .map((row) => summarize(row.message)),
            labels: result.labels.filter((label) => !step.ids || step.ids.includes(label.messageID)),
          },
          step.expect,
          name,
        )
        for (const [message, source] of result.sources) {
          expect(result.messages.includes(message)).toBe(true)
          if (source.row.startsWith("ctx_")) expect(source).toEqual({ row: source.row })
        }
      }
    }),
  )
}
