import { describe, expect, test } from "bun:test"
import { Wildcard } from "@opencode/core/util/wildcard"
import { Permission } from "@opencode/core/permission"

describe("named directory query matching", () => {
  test("a narrow question-mark Allow cannot consume a broader star query", () => {
    expect(Wildcard.match("C:/outside/a*", "C:/outside/a?")).toBe(true)
    expect(Wildcard.match("C:/outside/a*", "C:/outside/a?", true)).toBe(false)
    expect(Wildcard.match("C:/outside/a?", "C:/outside/a?", true)).toBe(true)
    expect(Wildcard.match("C:/outside/a?", "C:/outside/a*", true)).toBe(true)
    expect(Wildcard.match("C:/outside/a*", "C:/outside/*", true)).toBe(true)
  })

  test("class spelling cannot satisfy a rule's literal characters; input remains unchanged", () => {
    const expression = "C:/outside/a[12]"
    expect(Wildcard.match(expression, "C:/outside/*1*")).toBe(true)
    expect(Wildcard.match(expression, "C:/outside/*1*", true)).toBe(false)
    expect(Wildcard.match(expression, "C:/outside/a[12]", true)).toBe(false)
    expect(Wildcard.match(expression, "C:/outside/a?", true)).toBe(false)
    expect(Wildcard.match(expression, "C:/outside/*", true)).toBe(true)
    expect(Wildcard.match("C:/outside/[]a]", "C:/outside/*]", true)).toBe(false)
    expect(Wildcard.match("C:/outside/a[1]/*", "C:/outside/a?/*", true)).toBe(false)
    const cmd = "C:/outside/a[1]/*.txt"
    expect(Wildcard.match(cmd, cmd, true, cmd.length)).toBe(true)
    expect(expression).toBe("C:/outside/a[12]")
  })

  test("ordinary literal, shell and subagent rule evaluation is unchanged", () => {
    expect(Wildcard.match("C:/outside/a[1]/*", "C:/outside/a[1]/*")).toBe(true)
    expect(Permission.evaluate("shell", "git", [{ action: "shell", resource: "git *", effect: "allow" }]).effect).toBe(
      "allow",
    )
    expect(
      Permission.evaluate("subagent", "associate-a", [{ action: "subagent", resource: "associate-?", effect: "deny" }])
        .effect,
    ).toBe("deny")
    expect(Permission.patterns({ [Permission.PATTERNS]: ["C:/outside/a*"] })).toEqual(["C:/outside/a*"])
    expect(Permission.patterns({ [Permission.PATTERNS]: [7] })).toEqual([])
    expect(Permission.patterns(undefined)).toEqual([])
    expect(Permission.pattern({ [Permission.PATTERNS]: ["a"], [Permission.PREFIXES]: { a: -1 } }, "a")).toBe(0)
    expect(Permission.pattern({ [Permission.PATTERNS]: ["a"], [Permission.PREFIXES]: { a: 1 } }, "a")).toBe(1)
  })
})
