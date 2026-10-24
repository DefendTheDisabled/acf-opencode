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

const shape = new RegExp(`^(?:[a-z]+_)?([0-9a-f]{12})[0-9A-Za-z]{${length - 12}}$`)
const span = 2 ** 48
const skew = 86_400_000

// Orders two IDs made by `ascending` by creation. Their time field keeps milliseconds modulo 2^36, so it wraps every
// 795 days (last on 2026-08-14) and plain string order then puts newer IDs first. Each field is placed at its latest
// time not after `now` plus a day of clock skew, which is right for IDs up to about 794 days old. Other shapes (shorter
// legacy IDs, test fixtures) and equal fields keep plain string order. Descending IDs share the shape: do not pass them.
export function compare(a: string, b: string, now = Date.now()) {
  const limit = (now + skew) * 0x1000 + 0xfff
  const place = (id: string) => {
    const field = shape.exec(id)?.[1]
    return field === undefined ? undefined : limit - ((limit - parseInt(field, 16)) % span)
  }
  const x = place(a)
  const y = place(b)
  if (x === undefined || y === undefined || x === y) return a < b ? -1 : a > b ? 1 : 0
  return x < y ? -1 : 1
}
