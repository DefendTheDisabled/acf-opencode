import { expect, spyOn, test } from "bun:test"
import { and, eq } from "drizzle-orm"
import { Cause, Effect, Exit } from "effect"
import type { PreparedInput } from "@opencode/plugin/effect/acf-context"
import { SessionMessage } from "@opencode/schema/session-message"
import { ContextCommit } from "@opencode/core/acf/context/commit"
import { ContextHandoverUnit } from "@opencode/core/acf/context/handover-unit"
import { ContextView } from "@opencode/core/acf/context/view"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessageTable } from "@opencode/core/session/sql"
import { ContextFixture } from "./fixture.js"
import { M1cAdapter } from "./m1c-adapter.js"
import { testEffect } from "../../lib/effect.js"
import { facts, fixtureRows } from "./suite.js"

const it = testEffect(ContextFixture.layer)
const contracts = M1cAdapter.sources.flatMap((source) =>
  source.cases.map((fixture) => ({ ...fixture, file: source.file })),
)

for (const mode of ["prepare", "late"] as const)
  it.effect(`Q-AT actual ${mode} floor retains saved U when A completes inside its hook after note N`, () =>
    Effect.gen(function* () {
      const clock = spyOn(globalThis.performance, "now").mockReturnValue(0)
      yield* Effect.gen(function* () {
        const fixture = contracts.find(
          (fixture) => fixture.name === "qat-U-A-N-binds-U-for-preparation-operator-and-floor-then-completed-A",
        )!
        const raw = fixtureRows()
          .filter((row) => fixture.rows.includes(row.message.id))
          .toSorted((a, b) => a.seq - b.seq)
        const host = yield* M1cAdapter.create(raw)
        const loaded = yield* SessionHistory.loadPresentedEntries(host.db, host.id, "local")
        if (!loaded.presentation) throw new Error("Expected actual Core presentation")
        expect(loaded.presentation.tailSeq).toBe(raw[0]!.seq)
        expect(loaded.presentation.watermark).toBe(raw[2]!.seq)
        const current = (yield* host.store.session(host.id))!
        host.floor.trigger = true
        host.floor.result = {
          commit: {
            base: current.revision,
            records: [{ kind: "carrier", id: "saved-u", anchor: raw[0]!.message.id, text: "saved U" }],
          },
        }
        host.floor.during = M1cAdapter.complete(host, raw[1]!.message.id).pipe(Effect.orDie)
        const attempt = {
          facts: facts(current.revision, host.id),
          presentation: loaded.presentation,
          assistantMessageID: SessionMessage.ID.make("msg_next"),
          attempt: 1,
          boundary: "local" as const,
          projected: 100,
          refresh: Effect.void,
        }
        yield* (
          mode === "late"
            ? host.preparation.late(attempt, { message: "test overflow" }).pipe(Effect.asVoid)
            : host.preparation
                .observe(
                  attempt,
                  { system: [], messages: [], tools: [] } as unknown as PreparedInput["request"],
                  new Map(),
                )
                .pipe(Effect.asVoid)
        ).pipe(Effect.ensuring(Effect.sync(() => ContextCommit.closeFloor(host.id))))
        expect(host.floor.inputs).toHaveLength(1)
        expect(host.floor.inputs[0]!.tailSeq).toBe(raw[0]!.seq)
        const view = yield* ContextView.view(host.db, host.id, { presented: false })
        expect(view.commits.map((commit) => ({ seq: commit.authorSeq, id: commit.authorMessageID }))).toEqual([
          { seq: raw[0]!.seq, id: raw[0]!.message.id },
        ])
        const next = yield* SessionHistory.loadPresentedEntries(host.db, host.id, "local")
        expect(next.presentation?.tailSeq).toBe(raw[1]!.seq)
        expect(next.presentation?.watermark).toBe(raw[2]!.seq)
      }).pipe(Effect.ensuring(Effect.sync(() => clock.mockRestore())))
    }),
  )
test("Part 2 assembly inventory includes all 187 frozen cases, 937 steps and 17 refusal codes", () => {
  expect(new Set(contracts.map((fixture) => fixture.name)).size).toBe(contracts.length)
  const report = {
    files: M1cAdapter.sources.map((source) => ({
      file: source.file,
      cases: source.cases.length,
      steps: source.cases.reduce((count, fixture) => count + fixture.steps.length, 0),
    })),
    cases: contracts.length,
    steps: contracts.reduce((count, fixture) => count + fixture.steps.length, 0),
    imports: contracts.filter((fixture) => fixture.slice === "M3").length,
  }
  expect(report.cases).toBe(187)
  expect(report.steps).toBe(937)
  expect(report.imports).toBe(23)
  for (const [slice, count] of Object.entries({
    M1a: 43,
    M1b: 48,
    M1c: 35,
    M2a: 5,
    M3: 23,
    Part2: 12,
    QAL: 6,
    QAT: 15,
  }))
    expect(contracts.filter((fixture) => fixture.slice === slice)).toHaveLength(count)
  for (const [slice, counts] of [
    ["Part2", [0, 0, 0, 12]],
    ["QAL", [0, 0, 0, 6]],
    ["QAT", [0, 0, 0, 15]],
    ["M1c", [0, 4, 4, 27]],
  ] as const)
    expect(
      M1cAdapter.sources.map((source) => source.cases.filter((fixture) => fixture.slice === slice).length),
    ).toEqual([...counts])
  expect(new Set(contracts.flatMap((fixture) => fixture.steps.flatMap((step) => step.expectCodes ?? []))).size).toBe(17)
  console.log(`ASSEMBLY_INVENTORY ${JSON.stringify(report)}`)
})

// Every case uses actual ownership/handover, M3 commits and M2 preparation operations, with no external steps.
// The three user/synthetic content edits retain the disclosed internal native guard stimulus, not public edit ingress.
for (const fixture of contracts)
  it.effect(`assembled real C0 ${fixture.file}/${fixture.name}`, () =>
    Effect.gen(function* () {
      const external: Array<{ index: number; op: string }> = []
      const result = yield* M1cAdapter.run(fixture, {
        assembly: true,
        m2a: true,
        internalGuard: true,
        external: (index, op) => {
          external.push({ index, op })
        },
      })
      expect(result.name).toBe(fixture.name)
      expect(result.steps).toBe(fixture.steps.length)
      if (fixture.name === "drop-emptied-row") expect(result.labelOnly).toBe(1)
      expect(external).toEqual([])
    }),
  )

// Separate test scopes give the same fixed-ID scenario a fresh native DB, not a duplicate-session failure.
for (const wrong of [false, true])
  it.effect(`assembled driver discriminates a real commit from a false-rejection oracle (wrong=${wrong})`, () =>
    Effect.gen(function* () {
      const positive = contracts.find((fixture) => fixture.name === "at-or-before-omit-upper-bound-positive")!
      const negative = {
        ...positive,
        name: "assembly-negative-oracle",
        steps: positive.steps.map((step) => (step.op === "commit" ? { ...step, expectCodes: ["after-author"] } : step)),
      }
      const result = yield* M1cAdapter.run(wrong ? negative : positive, { assembly: true, m2a: true }).pipe(Effect.exit)
      if (!wrong) {
        if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
        expect(result.value.commits).toBe(1)
        return
      }
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("accepted invalid commit")
    }),
  )

// The old driver normalized BEFORE publishing, which could make native normalization look covered when it was not.
// The planted identity-only normalizer reads the real target seq, exactly the pre-Part-2 revert behavior.
for (const wrong of [false, true])
  it.effect(`assembled inside-unit revert reaches the native normalizer (identity-only=${wrong})`, () =>
    Effect.gen(function* () {
      const fixture = contracts.find(
        (fixture) => fixture.name === "part2-fork-at-handover-boundary-includes-entire-unit-and-remaps-pointer",
      )!
      const spy = wrong
        ? spyOn(ContextHandoverUnit, "normalize").mockImplementation((db, sessionID, messageID) =>
            db
              .select({ seq: SessionMessageTable.seq })
              .from(SessionMessageTable)
              .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, messageID)))
              .get()
              .pipe(
                Effect.map((row) => (row ? { id: messageID, seq: row.seq } : undefined)),
                Effect.orDie,
              ),
          )
        : undefined
      const result = yield* M1cAdapter.run(fixture, { assembly: true, m2a: true }).pipe(
        Effect.exit,
        Effect.ensuring(Effect.sync(() => spy?.mockRestore())),
      )
      if (!wrong) {
        if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
        expect(result.value.reverts).toBe(1)
        return
      }
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("native seed fidelity")
    }),
  )
