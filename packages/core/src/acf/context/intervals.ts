import type { SeqInterval } from "../../../../plugin/src/effect/acf-context-types.js"

export function merge(input: readonly SeqInterval[]): SeqInterval[] {
  return [...input]
    .sort((a, b) => a.lo - b.lo || a.hi - b.hi)
    .reduce<SeqInterval[]>((out, item) => {
      const last = out.at(-1)
      if (!last || last.hi + 1 < item.lo) {
        out.push({ ...item })
        return out
      }
      out[out.length - 1] = { lo: last.lo, hi: Math.max(last.hi, item.hi) }
      return out
    }, [])
}

export const contains = (intervals: readonly SeqInterval[], seq: number) =>
  intervals.some((item) => item.lo <= seq && seq <= item.hi)

export function complement(input: readonly SeqInterval[], lo: number, hi: number): SeqInterval[] {
  const state = merge(input).reduce<{ next: number; result: SeqInterval[] }>(
    (state, item) => {
      if (item.hi < state.next || item.lo > hi) return state
      if (state.next < item.lo) state.result.push({ lo: state.next, hi: Math.min(hi, item.lo - 1) })
      return { next: Math.max(state.next, item.hi + 1), result: state.result }
    },
    { next: lo, result: [] },
  )
  return state.next <= hi ? [...state.result, { lo: state.next, hi }] : state.result
}

/** Each keep belongs to its own omit. A keep does not override another omission. */
export function omitted(input: readonly { intervals: readonly SeqInterval[]; keep: readonly number[] }[]) {
  return merge(
    input.flatMap((item) => {
      const points = merge(item.keep.map((seq) => ({ lo: seq, hi: seq })))
      return item.intervals.flatMap((interval) => complement(points, interval.lo, interval.hi))
    }),
  )
}
