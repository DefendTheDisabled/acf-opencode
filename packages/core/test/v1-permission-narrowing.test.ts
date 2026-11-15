import { expect, test } from "bun:test"
import { Permission } from "../src/permission"
import { V1Permission } from "../src/database/v1-permission"
import { policies, requests, type Row } from "./fixture/v1-permission-narrowing.cases"

const native = (rows: ReadonlyArray<Row>): Permission.Ruleset =>
  rows.map(([action, resource, effect]) => ({ action, resource, effect }))
const legacy = (rows: ReadonlyArray<Row>) =>
  rows.map(([permission, pattern, action]) => ({ permission, pattern, action }))
const translated = (rows: ReadonlyArray<Row>) => {
  const result = V1Permission.translate(legacy(rows))
  if (result.type !== "translated") throw new Error("Valid synthetic rules must narrow")
  return result
}
const rank = { allow: 0, ask: 1, deny: 2 }

test("ASK widening never shadows an earlier DENY; the earlier mapping is a failing control", () => {
  const rows: Row[] = [
    ["read", "*", "deny"],
    ["read", "private/*", "ask"],
  ]
  expect(Permission.evaluate("read", "public.txt", translated(rows).permissions ?? []).effect).toBe("deny")
  expect(
    Permission.evaluate(
      "read",
      "public.txt",
      native([
        ["read", "*", "deny"],
        ["read", "*", "ask"],
      ]),
    ).effect,
  ).toBe("ask")
  // Ask on the originally covered private path is now STRICTER, not equal.
  expect(Permission.evaluate("read", "private/a.txt", native(rows)).effect).toBe("ask")
  expect(Permission.evaluate("read", "private/a.txt", translated(rows).permissions ?? []).effect).toBe("deny")
})

test("task glob protects native subagent; unchanged glob is a failing control", () => {
  const rows: Row[] = [["ta*", "*", "deny"]]
  const result = translated(rows)
  expect(result.permissions).toEqual(
    native([
      ["ta*", "*", "deny"],
      ["subagent", "*", "deny"],
    ]),
  )
  expect(Permission.evaluate("task", "general", native(rows)).effect).toBe("deny")
  expect(Permission.evaluate("subagent", "general", result.permissions ?? []).effect).toBe("deny")
  expect(Permission.evaluate("subagent", "general", native(rows)).effect).toBe("ask")
})

test("a confusable fully translatable rule stays byte-identical", () => {
  const expected = native([["webfetch", "https://example.test/*", "allow"]])
  const result = translated([["webfetch", "https://example.test/*", "allow"]])
  expect(JSON.stringify(result.permissions)).toBe(JSON.stringify(expected))
  expect(result.narrowed).toEqual([])
})

test("ordered narrowed policies are never looser on representative counterpart requests", () => {
  const counts = { equal: 0, stricter: 0 }
  // Concrete-request evaluator equivalence is calibrated separately against the actual unmodified V1
  // evaluate/decide source with these SAME policies/requests, not assumed from these field renames.
  for (const rows of policies) {
    const result = translated(rows)
    for (const effect of ["allow", "ask", "deny"] as const) {
      const agent = native([["*", "*", effect]])
      for (const request of requests) {
        const before = Permission.evaluate(request.before, request.oldresource, agent, native(rows)).effect
        const after = Permission.evaluate(request.after, request.resource, agent, result.permissions ?? []).effect
        expect({ rows, effect, request, before, after, safe: rank[after] >= rank[before] }).toMatchObject({
          safe: true,
        })
        if (!result.narrowed.length) expect(after).toBe(before)
        counts[after === before ? "equal" : "stricter"]++
      }
    }
  }
  expect(counts.equal).toBeGreaterThan(0)
  expect(counts.stricter).toBeGreaterThan(0)
})
