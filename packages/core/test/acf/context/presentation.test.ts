import { expect, test } from "bun:test"
import { ContextPresentation } from "@opencode/core/acf/context/presentation"
import { lineage } from "@opencode/core/acf/context/present"

test("Core's C0 alias requires explicit population and metadata lineage", () => {
  const population = { lo: 0, hi: Number.MAX_SAFE_INTEGER }
  const explicit: ContextPresentation.Options = { population, lineage: lineage([], population) }
  // @ts-expect-error Core may never silently use the portable complete-body fallback with partial bodies.
  const missing: ContextPresentation.Options = { population }
  expect(Object.hasOwn(explicit, "lineage")).toBe(true)
  expect(Object.hasOwn(missing, "lineage")).toBe(false)
  expect(ContextPresentation.render([], [], explicit)).toEqual([])
})
