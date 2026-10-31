// Compile-only Core project-reference check, intentionally outside the portable manifest.
import type * as Shared from "../../../../plugin/src/effect/acf-context.js"
import { contains } from "../../../src/acf/context/intervals.js"
import { applies, lineage, type Lineage, type LineageEntry } from "../../../src/acf/context/present.js"

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T
export type SharedEntriesMatch = Assert<Same<LineageEntry, Shared.LineageEntry>>
export type SharedAppliesMatch = Assert<Same<typeof applies, typeof Shared.applies>>
export const index: Lineage = lineage([{ id: "p", kind: "carrier", anchorSeq: 1, supersedes: [] }], { lo: 0, hi: 2 })
export const unit: boolean = applies({ unit: "p", anchorSeq: 1 }, { lo: 0, hi: 2 }, index)
export const included: boolean = contains([{ lo: 0, hi: 2 }], 1)
// @ts-expect-error the project-reference declaration must retain the real record-kind union
export const wrongKind: LineageEntry = { id: "p", kind: "invented", supersedes: [] }
// @ts-expect-error intervals must retain numeric bounds, not unresolved-import error types
export const wrongInterval = contains([{ lo: "zero", hi: 2 }], 1)
// @ts-expect-error the structural unit parameter is a record ID, not a number
export const wrongUnit = applies({ unit: 1 }, { lo: 0, hi: 2 }, index)
