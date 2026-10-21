import { describe, expect, test } from "bun:test"
import { buildMetadataDisplay } from "../../src/util/permission-metadata"

const RAW_CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/

describe("tui permission metadata", () => {
  describe("empty / non-object", () => {
    test("undefined, null, non-object, array, empty object -> empty:true", () => {
      for (const input of [undefined, null, 42, "str", true, [], [1, 2, 3], {}]) {
        const out = buildMetadataDisplay(input)
        expect(out.empty).toBe(true)
        expect(out.reasonMissing).toBe(false)
        expect(out.rows).toEqual([])
        expect(out.notices).toEqual([])
      }
    })
  })

  describe("reason extraction", () => {
    test("non-empty reason is lead line and excluded from rows", () => {
      const out = buildMetadataDisplay({ reason: "deleting orphaned entry 42" })
      expect(out.empty).toBe(false)
      expect(out.reason).toBe("deleting orphaned entry 42")
      expect(out.reasonMissing).toBe(false)
      expect(out.rows).toEqual([])
    })

    test("blank/whitespace reason -> reasonMissing, not shown as a row", () => {
      const out = buildMetadataDisplay({ reason: "   " })
      expect(out.reason).toBeUndefined()
      expect(out.reasonMissing).toBe(true)
      expect(out.rows).toEqual([])
    })

    test("no reason key but other metadata -> reasonMissing, rows rendered", () => {
      const out = buildMetadataDisplay({ operation: "delete" })
      expect(out.reasonMissing).toBe(true)
      expect(out.rows).toEqual([{ label: "operation", value: "delete" }])
    })

    test("reason matched case/space-insensitively", () => {
      const out = buildMetadataDisplay({ "  Reason ": "why" })
      expect(out.reason).toBe("why")
      expect(out.rows).toEqual([])
    })

    test("reason over char cap is truncated with visible marker", () => {
      const out = buildMetadataDisplay({ reason: "a".repeat(700) })
      expect(out.reason).toContain("(truncated: 600 of 700 chars)")
    })

    test("reason with many newlines is line-capped with visible marker", () => {
      const out = buildMetadataDisplay({ reason: "x\n".repeat(10) })
      expect(out.reason).toContain("more line")
    })
  })

  describe("ordering & reserved slots", () => {
    test("reserved keys ordered, extras keep insertion order", () => {
      const out = buildMetadataDisplay({
        extra1: "a",
        query: "SELECT 1",
        expected_rows: 5,
        target_table: "t",
        operation: "delete",
        extra2: "b",
      })
      expect(out.rows.map((r) => r.label)).toEqual([
        "operation",
        "target_table",
        "expected_rows",
        "query",
        "extra1",
        "extra2",
      ])
    })

    test("reserved key with markdown wrapper + odd casing is normalized & matched", () => {
      const out = buildMetadataDisplay({ normal: "x", "**OPERATION**": "delete" })
      expect(out.rows[0]).toEqual({ label: "OPERATION", value: "delete" })
      expect(out.rows[1]).toEqual({ label: "normal", value: "x" })
    })

    test("duplicate alias of a filled slot is demoted to an extra (still rendered)", () => {
      const out = buildMetadataDisplay({ operation: "a", action: "b" })
      expect(out.rows[0]).toEqual({ label: "operation", value: "a" })
      expect(out.rows[1]).toEqual({ label: "action", value: "b" })
    })

    test("safety key is exempt from key-count cap (never crowded out)", () => {
      const input: Record<string, unknown> = {}
      for (let i = 0; i < 45; i += 1) input[`k${i}`] = i
      input.sql = "DROP TABLE state_entries"
      const out = buildMetadataDisplay(input)
      expect(out.rows[0]).toEqual({ label: "sql", value: "DROP TABLE state_entries" })
      expect(out.rows.some((r) => r.label === "sql")).toBe(true)
      expect(out.notices.some((n) => n.includes("more fields"))).toBe(true)
    })
  })

  describe("value coercion (never throws)", () => {
    test("number / boolean / bigint", () => {
      const map = rowsMap(buildMetadataDisplay({ n: 42, b: true, big: 10n }))
      expect(map.n).toBe("42")
      expect(map.b).toBe("true")
      expect(map.big).toBe("10")
    })

    test("null", () => {
      expect(buildMetadataDisplay({ x: null }).rows[0]).toEqual({ label: "x", value: "null" })
    })

    test("undefined / function / symbol", () => {
      const map = rowsMap(buildMetadataDisplay({ u: undefined, f: () => {}, s: Symbol("z") }))
      expect(map.u).toBe("[undefined]")
      expect(map.f).toBe("[function]")
      expect(map.s).toBe("[symbol]")
    })

    test("array short -> compact json", () => {
      expect(buildMetadataDisplay({ list: [1, 2, 3] }).rows[0]!.value).toBe("[1,2,3]")
    })

    test("array long -> first N + (M total)", () => {
      const value = buildMetadataDisplay({ list: Array.from({ length: 25 }, (_, i) => i) }).rows[0]!.value
      expect(value.startsWith("[0,1,")).toBe(true)
      expect(value.endsWith("(25 total)")).toBe(true)
    })

    test("plain object -> compact json", () => {
      expect(buildMetadataDisplay({ obj: { a: 1 } }).rows[0]!.value).toBe('{"a":1}')
    })

    test("circular object -> [unserializable], no throw", () => {
      const circular: Record<string, unknown> = {}
      circular.self = circular
      expect(buildMetadataDisplay({ obj: circular }).rows[0]!.value).toBe("[unserializable]")
    })
  })

  describe("sanitization (visible escaping, never silent)", () => {
    test("ANSI CSI escape sequence is neutralized & shown verbatim; newline preserved", () => {
      const out = buildMetadataDisplay({ v: "\x1b[31mred\x1b[0m\x07\x00text", multi: "line1\nline2" })
      const map = rowsMap(out)
      expect(map.v).toBe("\\x1b[31mred\\x1b[0m\\x07\\x00text")
      expect(map.v).not.toMatch(RAW_CONTROL)
      expect(map.multi).toBe("line1\nline2")
    })

    test("OSC sequence (title / hyperlink) is neutralized", () => {
      const out = buildMetadataDisplay({ a: "\x1b]0;pwned\x07", b: "\x1b]8;;http://evil\x07click\x1b]8;;\x07" })
      const map = rowsMap(out)
      expect(map.a).toBe("\\x1b]0;pwned\\x07")
      expect(map.a).not.toMatch(RAW_CONTROL)
      expect(map.b).not.toMatch(RAW_CONTROL)
      expect(map.b).toContain("click")
    })

    test("tab and DEL escaped", () => {
      const map = rowsMap(buildMetadataDisplay({ t: "a\tb", d: "a\x7fb" }))
      expect(map.t).toBe("a\\x09b")
      expect(map.d).toBe("a\\x7fb")
    })

    test("Unicode bidi / zero-width / C1-CSI / line-separator escaped (anti-spoof)", () => {
      const map = rowsMap(
        buildMetadataDisplay({
          bidi: "a\u202eb",
          zw: "a\u200bb",
          c1: "a\u009bb",
          ls: "a\u2028b",
          bom: "a\ufeffb",
        }),
      )
      expect(map.bidi).toBe("a\\u202eb")
      expect(map.zw).toBe("a\\u200bb")
      expect(map.c1).toBe("a\\x9bb")
      expect(map.ls).toBe("a\\u2028b")
      expect(map.bom).toBe("a\\ufeffb")
      for (const v of Object.values(map)) expect(v).not.toMatch(RAW_CONTROL)
    })

    test("ANSI in a key/label is neutralized", () => {
      const out = buildMetadataDisplay({ "\x1b[31mkey": "v" })
      expect(out.rows[0]!.label).toBe("\\x1b[31mkey")
      expect(out.rows[0]!.label).not.toMatch(RAW_CONTROL)
    })
  })

  describe("caps (visible)", () => {
    test("over-long value truncated with visible marker", () => {
      const out = buildMetadataDisplay({ v: "a".repeat(2100) })
      expect(out.rows[0]!.value).toContain("(truncated: 2000 of 2100 chars)")
      expect(out.rows[0]!.value.startsWith("a".repeat(2000))).toBe(true)
    })

    test("value with many newlines is line-capped (no vertical flood)", () => {
      const out = buildMetadataDisplay({ v: "a\n".repeat(20) })
      expect(out.rows[0]!.value).toContain("more lines")
      expect(out.rows[0]!.value.split("\n").length).toBeLessThanOrEqual(VALUE_LINE_LIMIT)
    })

    test("over key-count cap -> +N more fields", () => {
      const input: Record<string, unknown> = {}
      for (let i = 0; i < 49; i += 1) input[`k${i}`] = i
      const out = buildMetadataDisplay(input)
      expect(out.rows.length).toBe(40)
      expect(out.notices).toContain("+9 more fields")
    })

    test("body budget bounds extras -> +N more fields", () => {
      const input: Record<string, unknown> = {}
      for (let i = 0; i < 8; i += 1) input[`k${i}`] = "a".repeat(2001)
      const out = buildMetadataDisplay(input)
      expect(out.rows.length).toBeLessThan(8)
      expect(out.rows.length).toBeGreaterThanOrEqual(1)
      expect(out.notices.some((n) => n.includes("more fields"))).toBe(true)
    })
  })

  describe("markdown is NOT interpreted (verbatim)", () => {
    test("sql / emphasis chars render verbatim", () => {
      const sql = "SELECT * FROM t WHERE a_b = '*' AND c = `x`"
      const map = rowsMap(buildMetadataDisplay({ sql, note: "**bold** _under_ `code`" }))
      expect(map.sql).toBe(sql)
      expect(map.note).toBe("**bold** _under_ `code`")
    })
  })

  describe("dedup of semantic keys", () => {
    test("only the first reason consumed; duplicate renders as a row", () => {
      const out = buildMetadataDisplay({ reason: "real", Reason: "other" })
      expect(out.reason).toBe("real")
      expect(out.rows).toEqual([{ label: "Reason", value: "other" }])
    })
  })

  describe("numeric-like keys (documented caveat)", () => {
    test("JS reorders integer-like keys to front in numeric order", () => {
      const out = buildMetadataDisplay({ "2": "b", "1": "a", x: "c" })
      expect(out.rows.map((r) => r.label)).toEqual(["1", "2", "x"])
    })
  })

  describe("totality", () => {
    test("never throws for arbitrary input shapes (incl. throwing getter / proxy)", () => {
      const circular: Record<string, unknown> = {}
      circular.self = circular
      const throwingGetter = {}
      Object.defineProperty(throwingGetter, "x", {
        enumerable: true,
        get() {
          throw new Error("boom")
        },
      })
      const throwingProxy = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("boom")
          },
        },
      )
      const inputs: unknown[] = [
        undefined,
        null,
        0,
        "",
        true,
        Symbol("s"),
        () => {},
        [],
        {},
        { a: undefined },
        { big: 10n },
        { nested: { deep: { x: [1, { y: 2 }] } } },
        { d: new Date(0) },
        { m: new Map() },
        { circular },
        circular,
        throwingGetter,
        throwingProxy,
      ]
      for (const input of inputs) {
        const run = () => buildMetadataDisplay(input)
        expect(run).not.toThrow()
        const out = run()
        expect(typeof out.empty).toBe("boolean")
        expect(Array.isArray(out.rows)).toBe(true)
        expect(Array.isArray(out.notices)).toBe(true)
      }
    })
  })
})

// VALUE_LINE_CAP (12) + 1 marker line.
const VALUE_LINE_LIMIT = 13

function rowsMap(out: { rows: { label: string; value: string }[] }): Record<string, string> {
  return Object.fromEntries(out.rows.map((r) => [r.label, r.value]))
}
