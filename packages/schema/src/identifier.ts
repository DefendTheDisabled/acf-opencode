export * as Identifier from "./identifier.js"

const length = 26
const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
let lastTimestamp = 0
let counter = 0

export function ascending() {
  return create(false)
}

export function descending() {
  return create(true)
}

export function create(descending: boolean, timestamp = Date.now()) {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp
    counter = 0
  }
  counter++

  const current = BigInt(timestamp) * 0x1000n + BigInt(counter)
  const value = descending ? ~current : current
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, "0"),
  ).join("")
  const bytes = crypto.getRandomValues(new Uint8Array(length - 12))
  return time + Array.from(bytes, (byte) => chars[byte % 62]).join("")
}

// Message and event ID shapes. Current: `ascending`'s 12-hex time field and 14 base62 characters, plus `_<seq>` on a
// fork's copies (core/src/session/projector.ts) or imported derived rows. Legacy: January 2026 short IDs, whose first
// 11 hex digits are creation milliseconds (v1 CP-029 census: lengths 23-27), with the same optional derived suffix.
const current = new RegExp(`^((?:[a-z]+_)?([0-9a-f]{12})[0-9A-Za-z]{${length - 12}})(?:_(\\d+))?$`)
const legacy = /^((?:[a-z]+_)?([0-9a-f]{11})[0-9A-Za-z]{8,12})(?:_(\d+))?$/
const span = 2 ** 48
const skew = 86_400_000

// Orders message IDs by creation. A current ID's time field keeps milliseconds modulo 2^36, so it wraps every 795 days
// (last on 2026-08-14) and plain string order then puts newer IDs first. Each field is placed at its latest time not
// after `now` plus a day of clock skew: right for IDs minted in the 2^36 ms before that (January 2026 IDs leave it in
// March 2028). Copies of one fork share its whole ID before `_<seq>` and follow their copied sequence; legacy IDs carry
// their full time. Other shapes, and ties, keep plain string order. Descending IDs share the current shape: do not
// pass them.
export function compare(a: string, b: string, now = Date.now()) {
  const limit = (now + skew) * 0x1000 + 0xfff
  const place = (id: string) => {
    const match = current.exec(id)
    if (match) return { time: limit - ((limit - parseInt(match[2], 16)) % span), base: match[1], seq: match[3] }
    const old = legacy.exec(id)
    if (!old) return undefined
    const time = parseInt(old[2], 16) * 0x1000
    return time > limit ? undefined : { time, base: old[1], seq: old[3] }
  }
  const x = place(a)
  const y = place(b)
  if (x && y && x.time !== y.time) return x.time < y.time ? -1 : 1
  // Only fork copies or derived rows of one source: other IDs can share a time field without sharing that source.
  if (x?.seq !== undefined && y?.seq !== undefined && x.base === y.base && Number(x.seq) !== Number(y.seq))
    return Number(x.seq) < Number(y.seq) ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}
