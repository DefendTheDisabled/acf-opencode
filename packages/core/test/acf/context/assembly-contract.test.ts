import { expect, test } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { ContextFixture } from "./fixture.js"
import { M1cAdapter } from "./m1c-adapter.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(ContextFixture.layer)
const contracts = M1cAdapter.sources.flatMap((source) =>
  source.cases.map((fixture) => ({ ...fixture, file: source.file })),
)
const deferred = (fixture: M1cAdapter.Contract, step: M1cAdapter.Step) =>
  fixture.slice === "M2a" || ["preRender", "project", "floor", "prepared", "reading"].includes(step.op)

test("assembly inventory names every frozen case and every still-external M2 passage/write", () => {
  expect(new Set(contracts.map((fixture) => fixture.name)).size).toBe(contracts.length)
  const report = {
    files: M1cAdapter.sources.map((source) => ({
      file: source.file,
      cases: source.cases.length,
      steps: source.cases.reduce((count, fixture) => count + fixture.steps.length, 0),
    })),
    cases: contracts.length,
    steps: contracts.reduce((count, fixture) => count + fixture.steps.length, 0),
    external: contracts.flatMap((fixture) =>
      fixture.steps.flatMap((step, index) =>
        deferred(fixture, step)
          ? [
              {
                case: fixture.name,
                index,
                op: step.op,
                reason:
                  fixture.slice === "M2a"
                    ? "M2a floor/prepared passage"
                    : "M2a hook passage or reading write; native reader facts/seeded downstream state are tested",
              },
            ]
          : [],
      ),
    ),
  }
  expect(
    report.external.every((step) => ["preRender", "project", "floor", "prepared", "reading"].includes(step.op)),
  ).toBe(true)
  console.log(`ASSEMBLY_INVENTORY ${JSON.stringify(report)}`)
})

// One run, all three slices. M3-labelled cases are native validator/projector ARRANGEMENTS, not M3 API acceptance.
// Reading bindings/usage are explicit seeds; preRender is a direct M1c wrapper proof, not the absent M2 runner site.
for (const fixture of contracts)
  it.effect(`assembled real C0 ${fixture.file}/${fixture.name}`, () =>
    Effect.gen(function* () {
      const external: Array<{ index: number; op: string }> = []
      const result = yield* M1cAdapter.run(fixture, {
        assembly: true,
        internalGuard: true,
        external: (index, op) => {
          external.push({ index, op })
        },
      })
      expect(result.name).toBe(fixture.name)
      if (fixture.name === "drop-emptied-row") expect(result.labelOnly).toBe(1)
      expect(external).toEqual(
        fixture.steps.flatMap((step, index) => (deferred(fixture, step) ? [{ index, op: step.op }] : [])),
      )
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
      const result = yield* M1cAdapter.run(wrong ? negative : positive, { assembly: true }).pipe(Effect.exit)
      if (!wrong) {
        if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause)
        expect(result.value.commits).toBe(1)
        return
      }
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("accepted invalid commit")
    }),
  )
