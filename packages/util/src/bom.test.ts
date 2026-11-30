import { expect, test } from "bun:test"
import { Bom } from "./bom.js"

test.each([
  { prefix: "", bom: false, expected: undefined },
  { prefix: "", bom: true, expected: "\uFEFF" },
  { prefix: "\uFEFF", bom: false, expected: "" },
  { prefix: "\uFEFF", bom: true, expected: undefined },
  { prefix: "\uFEFF\uFEFF", bom: false, expected: "" },
  { prefix: "\uFEFF\uFEFF", bom: true, expected: "\uFEFF" },
])("syncBytes(%j)", (row) => {
  const encoder = new TextEncoder()
  const text = "a\uFEFF\u00e9"
  const input = encoder.encode(row.prefix + text)

  expect(Bom.syncBytes(input, row.bom)).toEqual({
    text,
    bytes: row.expected === undefined ? undefined : encoder.encode(row.expected + text),
  })
  expect(input).toEqual(encoder.encode(row.prefix + text))
})

// ACF: only the BOM changes, so the bytes of a file that is not valid UTF-8 survive.
test.each([
  { prefix: [], bom: true, expected: [0xef, 0xbb, 0xbf] },
  { prefix: [0xef, 0xbb, 0xbf], bom: false, expected: [] },
  { prefix: [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf], bom: true, expected: [0xef, 0xbb, 0xbf] },
])("syncBytes keeps bytes that are not UTF-8 (%j)", (row) => {
  // "a", a Latin-1 e-acute, "b" and 0xFF.
  const body = [0x61, 0xe9, 0x62, 0xff]

  expect(Bom.syncBytes(new Uint8Array([...row.prefix, ...body]), row.bom)).toEqual({
    text: "a\uFFFDb\uFFFD",
    bytes: new Uint8Array([...row.expected, ...body]),
  })
})
