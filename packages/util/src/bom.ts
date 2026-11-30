export * as Bom from "./bom.js"

import { Effect } from "effect"
import type { FSUtil } from "./fs-util.js"

const code = 0xfeff
const value = String.fromCharCode(code)

export function split(text: string) {
  const stripped = text.replace(/^\uFEFF+/, "")
  return { bom: stripped.length !== text.length, text: stripped }
}

export function join(text: string, bom: boolean) {
  const stripped = split(text).text
  return bom ? value + stripped : stripped
}

export function has(content: Uint8Array) {
  return content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf
}

export function decodeBytes(content: Uint8Array) {
  return split(decode(content))
}

// ACF: only the leading BOMs change, byte for byte, so the rest of a file that is not valid UTF-8 (a formatter's output,
// say) is written back as it was instead of with U+FFFD in place of its other bytes.
export function syncBytes(content: Uint8Array, bom: boolean) {
  const decoded = decode(content)
  const current = split(decoded)
  // Each leading U+FEFF decodes from the three bytes EF BB BF; invalid bytes decode to U+FFFD instead.
  const start = (decoded.length - current.text.length) * 3
  const prefix = bom ? encoded : new Uint8Array()
  if (start === prefix.length) return { text: current.text, bytes: undefined }
  const body = content.subarray(start)
  const bytes = new Uint8Array(prefix.length + body.length)
  bytes.set(prefix)
  bytes.set(body, prefix.length)
  return { text: current.text, bytes }
}

const encoded = new Uint8Array([0xef, 0xbb, 0xbf])

export const readFile = Effect.fn("Bom.readFile")(function* (fs: FSUtil.Interface, filepath: string) {
  return decodeBytes(yield* fs.readFile(filepath))
})

export const syncFile = Effect.fn("Bom.syncFile")(function* (fs: FSUtil.Interface, filepath: string, bom: boolean) {
  const synced = syncBytes(yield* fs.readFile(filepath), bom)
  if (synced.bytes) yield* fs.writeWithDirs(filepath, synced.bytes)
  return synced.text
})

function decode(content: Uint8Array) {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(content)
}
