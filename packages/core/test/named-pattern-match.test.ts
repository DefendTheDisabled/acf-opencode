import { describe, expect, test } from "bun:test"
import { Wildcard } from "@opencode/core/util/wildcard"
import { Permission } from "@opencode/core/permission"

// ACF: the declared-pattern query is Wildcard.match's fourth argument (its literal prefix length); the third is
// upstream's ignoreCase.
describe("named directory query matching", () => {
  test("a narrow question-mark Allow cannot consume a broader star query", () => {
    expect(Wildcard.match("C:/outside/a*", "C:/outside/a?")).toBe(true)
    expect(Wildcard.match("C:/outside/a*", "C:/outside/a?", false, 0)).toBe(false)
    expect(Wildcard.match("C:/outside/a?", "C:/outside/a?", false, 0)).toBe(true)
    expect(Wildcard.match("C:/outside/a?", "C:/outside/a*", false, 0)).toBe(true)
    expect(Wildcard.match("C:/outside/a*", "C:/outside/*", false, 0)).toBe(true)
  })

  test("class spelling cannot satisfy a rule's literal characters; input remains unchanged", () => {
    const expression = "C:/outside/a[12]"
    expect(Wildcard.match(expression, "C:/outside/*1*")).toBe(true)
    expect(Wildcard.match(expression, "C:/outside/*1*", false, 0)).toBe(false)
    expect(Wildcard.match(expression, "C:/outside/a[12]", false, 0)).toBe(false)
    expect(Wildcard.match(expression, "C:/outside/a?", false, 0)).toBe(false)
    expect(Wildcard.match(expression, "C:/outside/*", false, 0)).toBe(true)
    expect(Wildcard.match("C:/outside/[]a]", "C:/outside/*]", false, 0)).toBe(false)
    expect(Wildcard.match("C:/outside/a[1]/*", "C:/outside/a?/*", false, 0)).toBe(false)
    const cmd = "C:/outside/a[1]/*.txt"
    expect(Wildcard.match(cmd, cmd, false, cmd.length)).toBe(true)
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

  // An ordinary read, edit, cwd or literal shell approval carries no pattern hint and asks for its folder as `dir/*`.
  // That final star stands for the folder; a narrow `?` Allow (a saved named grant, or a configured rule) must not
  // read it as one filename character and approve the whole folder.
  test("an ordinary folder request's final separator-star is the folder, not one filename character", () => {
    const allow = (resource: string): Permission.Ruleset => [
      { action: "external_directory", resource, effect: "allow" },
    ]
    const ordinary = Permission.scoped({ action: "external_directory", metadata: undefined })

    // Control: the native public evaluation is unchanged and still matches the request's raw text.
    expect(Permission.evaluate("external_directory", "C:/x/*", allow("C:/x/?")).effect).toBe("allow")

    // Either separator: the narrow Allow does not approve the folder, so the request asks.
    expect(ordinary("C:/x/*", allow("C:/x/?")).effect).toBe("ask")
    expect(ordinary("C:\\x\\*", allow("C:\\x\\?")).effect).toBe("ask")
    // The narrow Allow no longer hides an earlier folder deny.
    const shadowed: Permission.Ruleset = [
      { action: "external_directory", resource: "C:/x/*", effect: "deny" },
      ...allow("C:/x/?"),
    ]
    expect(ordinary("C:/x/*", shadowed).effect).toBe("deny")

    // The scope it was saved for still matches: the same named query, and a concrete one-character name.
    const named = Permission.scoped({
      action: "external_directory",
      metadata: { [Permission.PATTERNS]: ["C:/x/?"], [Permission.PREFIXES]: { "C:/x/?": 5 } },
    })
    expect(named("C:/x/?", allow("C:/x/?")).effect).toBe("allow")
    expect(ordinary("C:/x/a", allow("C:/x/?")).effect).toBe("allow")

    // Controls: a folder, a root or a real-character `?` Allow still answers the folder request.
    expect(ordinary("C:/x/*", allow("C:/x/*")).effect).toBe("allow")
    expect(ordinary("C:/x/*", allow("C:/**")).effect).toBe("allow")
    expect(ordinary("C:/x/*", allow("C:/?/*")).effect).toBe("allow")
    // Deny keeps native matching, other actions keep raw matching, and a star without a separator is no folder.
    expect(ordinary("C:/x/*", [{ action: "external_directory", resource: "C:/x/?", effect: "deny" }]).effect).toBe(
      "deny",
    )
    const read = Permission.scoped({ action: "read", metadata: undefined })
    expect(read("C:/x/*", [{ action: "read", resource: "C:/x/?", effect: "allow" }]).effect).toBe("allow")
    expect(ordinary("C:/x*", allow("C:/x?")).effect).toBe("allow")

    // Known fail-safe edge, shared with v1: a rule `?` no longer matches a literal `*` in the folder's own name
    // (possible on POSIX), so that folder asks; a literal `?` in the name is still matched.
    expect(ordinary("/outside/lit*dir/*", allow("/outside/lit?dir/*")).effect).toBe("ask")
    expect(ordinary("/outside/lit?dir/*", allow("/outside/lit?dir/*")).effect).toBe("allow")
  })
})
