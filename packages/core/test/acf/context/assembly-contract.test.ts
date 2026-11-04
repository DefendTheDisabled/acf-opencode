import { expect, test } from "bun:test"
import { Cause, Effect, Exit } from "effect"
import { ContextFixture } from "./fixture.js"
import { M1cAdapter } from "./m1c-adapter.js"
import { testEffect } from "../../lib/effect.js"

const it = testEffect(ContextFixture.layer)
const contracts = M1cAdapter.sources.flatMap((source) =>
  source.cases.map((fixture) => ({ ...fixture, file: source.file })),
)
test("Part 2 assembly inventory includes all 169 frozen cases, 865 steps and 17 refusal codes", () => {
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
  expect(report.cases).toBe(169)
  expect(report.steps).toBe(865)
  expect(report.imports).toBe(23)
  for (const [slice, count] of Object.entries({ M1a: 43, M1b: 46, M1c: 35, M2a: 5, M3: 23, Part2: 11, QAL: 6 }))
    expect(contracts.filter((fixture) => fixture.slice === slice)).toHaveLength(count)
  for (const [slice, counts] of [
    ["Part2", [0, 0, 0, 11]],
    ["QAL", [0, 0, 0, 6]],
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
