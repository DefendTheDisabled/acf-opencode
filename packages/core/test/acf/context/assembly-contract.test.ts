import { expect, test } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { ContextFixture } from "./fixture.js"
import { M1cAdapter } from "./m1c-adapter.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(ContextFixture.layer)
const contracts = M1cAdapter.sources.flatMap((source) =>
  source.cases.map((fixture) => ({ ...fixture, file: source.file })),
)
test("M2 assembly inventory includes every frozen case with no external hook or import step", () => {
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
  expect(report.cases).toBe(162)
  expect(report.steps).toBe(804)
  expect(report.imports).toBe(23)
  console.log(`ASSEMBLY_INVENTORY ${JSON.stringify(report)}`)
})

// P2 assembly owns the ten Part2 drivers. Until all slices are joined, those exact identities fail openly;
// no external fake pass or skip is substituted for native evidence.
// Other cases use actual M3 commits and actual M2 preparation operations, no external steps.
// The three user/synthetic content edits retain the disclosed internal native guard stimulus, not public edit ingress.
for (const fixture of contracts)
  it.effect(
    `${fixture.name === "content-change-overrides-owner-retirement-before-revert" ? "AWAITING C0 pin (not fixture pass)" : fixture.slice === "Part2" ? "BLOCKED by P2 assembly (not fixture pass)" : "assembled real C0"} ${fixture.file}/${fixture.name}`,
    () =>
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
