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

const field = /^(?:[a-z]+_)?([0-9a-f]{12})/
const span = 2 ** 48

// Orders two ascending IDs by creation. Their 48-bit time field (milliseconds × 4096 + counter) wraps every
// 2^36 ms, about 795 days (last on 2026-08-14), so plain string order puts the newer of two IDs that straddle
// a wrap first. The field is compared as a serial number instead, which is right for IDs created within about
// 397 days of each other. IDs without the field (test fixtures) keep plain string order.
export function compare(a: string, b: string) {
  const x = field.exec(a)?.[1]
  const y = field.exec(b)?.[1]
  if (x === undefined || y === undefined || x === y) return a < b ? -1 : a > b ? 1 : 0
  return (parseInt(y, 16) - parseInt(x, 16) + span) % span < span / 2 ? -1 : 1
}
