export * as CacheHoldPool from "./pool.js"

export interface Pool {
  readonly take: (bytes: number) => boolean
  readonly release: (bytes: number) => void
  readonly used: () => number
  readonly free: () => number
}

export const make = (ceiling = 64 * 1024 * 1024): Pool => {
  const state = { bytes: 0 }
  return {
    take: (bytes) => {
      if (state.bytes + bytes > ceiling) return false
      state.bytes += bytes
      return true
    },
    release: (bytes) => {
      state.bytes -= bytes
    },
    used: () => state.bytes,
    free: () => ceiling - state.bytes,
  }
}

// The byte budget, unlike policy/circuit state, is shared by every Location in this process.
export const shared = make()
