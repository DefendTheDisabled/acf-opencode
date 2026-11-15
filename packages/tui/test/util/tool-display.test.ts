import { describe, expect, test } from "bun:test"
import { stringWidth } from "../../src/util/string-width"
import {
  canonicalToolName,
  executeCallSummary,
  finiteNumber,
  primitiveInputSummary,
  toolCallSummary,
  toolDisplayMetadata,
  webSearchProviderLabel,
} from "../../src/util/tool-display"

test("normalizes shared tool primitives", () => {
  expect(["bash", "task", "apply_patch", "plugin_tool"].map(canonicalToolName)).toEqual([
    "shell",
    "subagent",
    "patch",
    "plugin_tool",
  ])
  expect([finiteNumber(-1.5), finiteNumber(Number.NaN), finiteNumber("1")]).toEqual([-1.5, undefined, undefined])
  expect(primitiveInputSummary({ command: "pwd", count: 2, nested: {} })).toBe("[command=pwd, count=2]")
  expect(primitiveInputSummary({ path: "src/a.ts", line: 2 }, ["path"])).toBe("[line=2]")
})

describe("tool call summaries", () => {
  // The execute-management shape: one long top-level string beside a short flag.
  const long = {
    continuity: Array.from({ length: 40 }, (_, index) => `word${index}`).join(" "),
    refreshInstructions: true,
  }

  test("a width cuts the line to that many columns and ends in an ellipsis", () => {
    for (const width of [60, 20, 5]) {
      const line = toolCallSummary("execute-management", long, width)
      expect(stringWidth(line)).toBe(width)
      expect(line.endsWith("…")).toBe(true)
    }
    const cut = toolCallSummary("execute-management", long, 60)
    expect(cut.startsWith("execute-management [continuity=word0 word1")).toBe(true)
    // An execute call's summary is bounded the same way.
    expect(executeCallSummary({ tool: "execute-management", status: "completed", input: long }, 60)).toBe(cut)
  })

  test("a line that fits, or no width, is unchanged", () => {
    const short = { city: "Tokyo", units: "celsius" }
    expect(toolCallSummary("demo_get_weather", short, 80)).toBe("demo_get_weather [city=Tokyo, units=celsius]")
    expect(toolCallSummary("demo_get_weather", short)).toBe("demo_get_weather [city=Tokyo, units=celsius]")
    expect(toolCallSummary("execute-management", long)).toContain("word39")
    expect(executeCallSummary({ tool: "session.get", status: "completed" })).toBe("session.get")
  })
})

describe("webSearchProviderLabel", () => {
  test("labels known providers", () => {
    expect(webSearchProviderLabel("parallel")).toBe("Web Search via Parallel")
    expect(webSearchProviderLabel("exa")).toBe("Web Search via Exa")
    expect(webSearchProviderLabel("firecrawl")).toBe("Web Search via Firecrawl")
    expect(webSearchProviderLabel("tavily")).toBe("Web Search via Tavily")
    expect(webSearchProviderLabel("opencode")).toBe("Web Search via OpenCode")
  })

  test("labels providers dynamically", () => {
    expect(webSearchProviderLabel("other")).toBe("Web Search via Other")
  })

  for (const [name, provider] of [
    ["undefined", undefined],
    ["null", null],
    ["an object", {}],
    ["an array", []],
    ["a number", 1],
    ["an empty string", ""],
  ] as const) {
    test(`uses the generic label for ${name}`, () => {
      expect(webSearchProviderLabel(provider)).toBe("Web Search")
    })
  }
})

describe("toolDisplayMetadata", () => {
  test("returns tool metadata for non-pending states", () => {
    const metadata = { provider: "parallel", numResults: 3 }

    expect(toolDisplayMetadata({ status: "running", metadata })).toBe(metadata)
    expect(toolDisplayMetadata({ status: "completed", metadata })).toBe(metadata)
    expect(toolDisplayMetadata({ status: "error", metadata })).toBe(metadata)
  })

  test("does not expose pending or malformed metadata", () => {
    expect(toolDisplayMetadata({ status: "streaming", metadata: { provider: "exa" } })).toEqual({})
    expect(toolDisplayMetadata({ status: "completed" })).toEqual({})
    expect(toolDisplayMetadata({ status: "completed", metadata: null })).toEqual({})
    expect(toolDisplayMetadata({ status: "completed", metadata: [] })).toEqual({})
    expect(toolDisplayMetadata(undefined)).toEqual({})
  })
})
