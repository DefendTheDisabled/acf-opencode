import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { ContextFixture } from "./fixture"
import { M1cAdapter } from "./m1c-adapter"
import { testEffect } from "../../lib/effect"

const operations = new Set(["floor", "prepared", "preRender", "reading"])
const contracts = M1cAdapter.sources.flatMap((source) =>
  source.cases
    .filter((fixture) => fixture.slice === "M2a" || fixture.steps.some((step) => operations.has(step.op)))
    .map((fixture) => ({ ...fixture, file: source.file })),
)
const it = testEffect(ContextFixture.layer)

test("native M2a inventory covers all 51 frozen hook/write aspects, including Q-AT", () => {
  expect(contracts.flatMap((fixture) => fixture.steps.filter((step) => operations.has(step.op)))).toHaveLength(51)
  expect(
    contracts
      .filter((fixture) => fixture.slice === "QAT")
      .flatMap((fixture) => fixture.steps.filter((step) => operations.has(step.op))),
  ).toHaveLength(2)
})

for (const fixture of contracts)
  it.effect(`native M2a C0 ${fixture.file}/${fixture.name}`, () =>
    Effect.gen(function* () {
      const external: string[] = []
      const result = yield* M1cAdapter.run(fixture, {
        assembly: true,
        m2a: true,
        internalGuard: true,
        external: (_index, op) => {
          external.push(op)
        },
      })
      expect(result.name).toBe(fixture.name)
      expect(external).toEqual([])
    }),
  )

for (const wrong of [false, true])
  it.effect(`native prepared observation discriminates the floor outcome oracle (wrong=${wrong})`, () =>
    Effect.gen(function* () {
      const positive = contracts.find((fixture) => fixture.name === "prepared-floor-commit-outcome")!
      const negative = {
        ...positive,
        steps: positive.steps.map((step) =>
          step.op === "prepared" && step.expect
            ? {
                ...step,
                expect: { floor: { mode: "prepare", accepted: "fallback" } },
              }
            : step,
        ),
      }
      const result = yield* M1cAdapter.run(wrong ? negative : positive, { assembly: true, m2a: true }).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(wrong)
    }),
  )
