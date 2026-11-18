// ACF role/model profiles (CP-ocp-102 C-3): the tagged-role compiler. Each behaviour is paired with a confusable
// control that must come out the other way, and expected texts are written out rather than derived from the compiler.
import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/schema/model"
import { ProfileSystem } from "@opencode/core/acf/profiles/system"

const ref = (input: string) => Model.Ref.parse(input)
const claude = ref("anthropic/opus-5-5#max")
const sol = ref("openai/gpt-6.1-sol#high")
const other = ref("google/gemini-3.8-flash")

// One terminated line per argument, so each test states its line endings once.
const lf = (...lines: string[]) => lines.map((line) => `${line}\n`).join("")
const crlf = (...lines: string[]) => lines.map((line) => `${line}\r\n`).join("")

const claudeOpen = '<acf-model ids="anthropic/opus-5-5 anthropic/opus-5">'
const solOpen = '<acf-model ids="openai/gpt-6.1-sol">'
const close = "</acf-model>"
// A literal tag line, for the escape tests.
const literal = '<acf-model ids="x/y">'
// The role file form from CP-ocp-102 C-3.
const role = lf("Shared role.", claudeOpen, "Claude guidance.", close, "More shared.", solOpen, "Sol guidance.", close)

const run = (text: string | undefined, model = claude, options?: ProfileSystem.Options) =>
  ProfileSystem.compile(text, model, options)

/** The CompileError a compile throws, for field assertions; a compile that returns fails the test. */
const failure = (text: string, model = claude, options?: ProfileSystem.Options) => {
  try {
    ProfileSystem.compile(text, model, options)
  } catch (error) {
    if (error instanceof ProfileSystem.CompileError) return error
    throw error
  }
  throw new Error("expected compile to throw a CompileError")
}
const where = (error: ProfileSystem.CompileError) => ({ reason: error.reason, line: error.line })

describe("ProfileSystem.compile: native default and untagged text", () => {
  test("no configured system stays the native default", () => {
    expect(run(undefined)).toEqual({ system: undefined, diagnostics: [] })
    // Control: an empty string is configured text and comes back as it is.
    expect(run("").system).toBe("")
  })

  test("returns untagged text byte for byte, whitespace-only text included", () => {
    const catalog = { models: new Set(["anthropic/opus-5-5"]) }
    for (const text of [
      "plain role text",
      " ",
      "\n",
      "  \t\r\n\r\n",
      crlf("one", "", "two") + "no final newline",
      lf("one", "two"),
    ]) {
      expect(run(text, claude, catalog)).toEqual({ system: text, diagnostics: [] })
    }
  })

  test("keeps the backslash of an escape-looking line when the text has no real tag", () => {
    const text = lf("Role text.", '\\<acf-model ids="a/b">', "  \\</acf-model>")
    expect(run(text).system).toBe(text)
    // Control: beside a real section the same two lines lose exactly their backslash.
    expect(run(text + lf(claudeOpen, "Claude.", close)).system).toBe(
      lf("Role text.", '<acf-model ids="a/b">', "  </acf-model>", "Claude."),
    )
  })

  test("does not take inline, quoted or look-alike mentions for tags", () => {
    const mentions = lf(
      'Open a section with "<acf-model ids=\'a/b\'>" and end it with "</acf-model>".',
      '`<acf-model ids="a/b">` alone on a line opens a section.',
      "<acf-model-note>not a tag</acf-model-note>",
      '<acf-models ids="a/b">',
      '<ACF-MODEL ids="a/b">',
      "</ACF-MODEL>",
    )
    expect(run(mentions).system).toBe(mentions)
    // Control: beside a real section they stay verbatim and neither open nor close anything.
    const tagged = mentions + lf(claudeOpen, "Claude.", close)
    expect(run(tagged, claude).system).toBe(mentions + lf("Claude."))
    expect(run(tagged, other).system).toBe(mentions)
  })
})

describe("ProfileSystem.compile: selection", () => {
  test("keeps a section in place for a model it names and removes the rest with their tag lines", () => {
    expect(run(role, claude).system).toBe(lf("Shared role.", "Claude guidance.", "More shared."))
    expect(run(role, sol).system).toBe(lf("Shared role.", "More shared.", "Sol guidance."))
    // Control: a model no section names receives only the shared text.
    expect(run(role, other).system).toBe(lf("Shared role.", "More shared."))
  })

  test("a tag's selectors are alternatives, and every section that names the model stays in its own place", () => {
    // Either id on the first tag selects its section.
    expect(run(role, ref("anthropic/opus-5")).system).toBe(lf("Shared role.", "Claude guidance.", "More shared."))
    const overlap = lf(
      "A",
      claudeOpen,
      "B",
      close,
      "C",
      '<acf-model ids="openai/gpt-6.1-sol anthropic/opus-5">',
      "D",
      close,
      "E",
    )
    expect(run(overlap, ref("anthropic/opus-5")).system).toBe(lf("A", "B", "C", "D", "E"))
    expect(run(overlap, ref("anthropic/opus-5-5")).system).toBe(lf("A", "B", "C", "E"))
    expect(run(overlap, sol).system).toBe(lf("A", "C", "D", "E"))
    expect(run(overlap, other).system).toBe(lf("A", "C", "E"))
  })

  test("selectors are exact configured keys, never prefixes, patterns or case-folded", () => {
    const text = lf("Shared.", '<acf-model ids="anthropic/opus-5-5">', "Opus 5.5.", close)
    expect(run(text, ref("anthropic/opus-5-5")).system).toBe(lf("Shared.", "Opus 5.5."))
    for (const near of [
      "anthropic/opus-5",
      "anthropic/opus-5-5-fast",
      "anthropic/opus",
      "openai/opus-5-5",
      "Anthropic/opus-5-5",
      "anthropic/Opus-5-5",
    ]) {
      expect(run(text, ref(near)).system).toBe(lf("Shared."))
    }
  })

  test("a model id may contain slashes; the provider is what precedes the first one", () => {
    const text = lf("Shared.", '<acf-model ids="openrouter/anthropic/claude-4">', "Routed.", close)
    expect(run(text, ref("openrouter/anthropic/claude-4")).system).toBe(lf("Shared.", "Routed."))
    // Controls: the same id under another provider, and the model id alone.
    expect(run(text, ref("anthropic/claude-4")).system).toBe(lf("Shared."))
    expect(run(text, ref("openrouter/claude-4")).system).toBe(lf("Shared."))
  })

  test("the operation model's variant never changes the result", () => {
    for (const model of [
      "anthropic/opus-5-5",
      "anthropic/opus-5-5#max",
      "anthropic/opus-5-5#low",
      "anthropic/opus-5-5#default",
    ]) {
      expect(run(role, ref(model)).system).toBe(lf("Shared role.", "Claude guidance.", "More shared."))
    }
    // Control: the model id, unlike the variant, selects.
    expect(run(role, ref("anthropic/opus-5-6#max")).system).toBe(lf("Shared role.", "More shared."))
  })

  test("tag lines may be indented and padded, and a body keeps its own indentation", () => {
    const text = lf("Shared.", `  \t${claudeOpen}  `, "  indented body", "\ttabbed body", " \t</acf-model>\t ", "Tail.")
    expect(run(text, claude).system).toBe(lf("Shared.", "  indented body", "\ttabbed body", "Tail."))
    expect(run(text, other).system).toBe(lf("Shared.", "Tail."))
    // Blanks inside the tag, between selectors and before the closing bracket are allowed too.
    const loose = lf(
      "Shared.",
      '<acf-model \t ids="anthropic/opus-5-5   openai/gpt-6.1-sol" >',
      "Body.",
      "</acf-model\t>",
    )
    expect(run(loose, sol).system).toBe(lf("Shared.", "Body."))
    expect(run(loose, other).system).toBe(lf("Shared."))
  })
})

describe("ProfileSystem.compile: bytes and line endings", () => {
  test("CRLF text keeps each kept line's CRLF and loses the removed lines whole", () => {
    const text = crlf("Shared.", claudeOpen, "Claude.", close, "Tail.")
    expect(run(text, claude).system).toBe(crlf("Shared.", "Claude.", "Tail."))
    expect(run(text, other).system).toBe(crlf("Shared.", "Tail."))
  })

  test("mixed line endings are kept per line", () => {
    const text = "One\r\n" + claudeOpen + "\nTwo\n" + close + "\r\nThree\r\nFour\n"
    expect(run(text, claude).system).toBe("One\r\nTwo\nThree\r\nFour\n")
    expect(run(text, other).system).toBe("One\r\nThree\r\nFour\n")
  })

  test("empty lines are kept wherever they stand", () => {
    const text = lf("Shared.", "", claudeOpen, "", "Claude.", "", close, "", "Tail.")
    expect(run(text, claude).system).toBe(lf("Shared.", "", "", "Claude.", "", "", "Tail."))
    expect(run(text, other).system).toBe(lf("Shared.", "", "", "Tail."))
  })

  test("a final line without a newline is kept exactly, and a closing tag may be the last line", () => {
    const text = lf("Shared.", claudeOpen, "Claude.", close) + "Tail without newline"
    expect(run(text, claude).system).toBe(lf("Shared.", "Claude.") + "Tail without newline")
    expect(run(text, other).system).toBe(lf("Shared.") + "Tail without newline")
    // Control: given its newline, the same last line keeps it.
    expect(run(text + "\n", other).system).toBe(lf("Shared.", "Tail without newline"))
    const ending = lf("Shared.", claudeOpen, "Claude.") + close
    expect(run(ending, claude).system).toBe(lf("Shared.", "Claude."))
    expect(run(ending, other).system).toBe(lf("Shared."))
  })

  test("a section may start the text and another may end it", () => {
    const text = lf(claudeOpen, "Claude.", close, "Middle.", solOpen, "Sol.", close)
    expect(run(text, claude).system).toBe(lf("Claude.", "Middle."))
    expect(run(text, sol).system).toBe(lf("Middle.", "Sol."))
    expect(run(text, other).system).toBe(lf("Middle."))
  })
})

describe("ProfileSystem.compile: escaped literal tag lines", () => {
  test("an escaped opening or closing line loses its one backslash and is never a delimiter", () => {
    const text = lf("Shared.", claudeOpen, "Claude.", `\\${literal}`, `  \\${close}`, "More Claude.", close, "Tail.")
    // The escaped closing line does not end the section: the lines after it are still Claude's.
    expect(run(text, claude).system).toBe(lf("Shared.", "Claude.", literal, `  ${close}`, "More Claude.", "Tail."))
    // Control: a discarded section stays discarded, escaped lines included.
    expect(run(text, other).system).toBe(lf("Shared.", "Tail."))
  })

  test("escaped lines outside any section are shared text and count as unconditional text", () => {
    const text = lf(`\\${literal}`, claudeOpen, "Claude.", close, `\\${close}`)
    expect(run(text, claude).system).toBe(lf(literal, "Claude.", close))
    expect(run(text, other).system).toBe(lf(literal, close))
  })

  test("only one backslash directly before the reserved tag name is an escape", () => {
    // Two backslashes, a blank after the backslash, a mid-line backslash and a look-alike tag name are plain text.
    const plain = [`\\\\${literal}`, `\\ ${literal}`, `text \\${literal}`, '\\<acf-models ids="x/y">']
    const text = lf("Shared.", claudeOpen, "Claude.", close, ...plain, `\\${literal}`)
    // They stay as written; the single backslash before the reserved name is removed.
    expect(run(text, other).system).toBe(lf("Shared.", ...plain, literal))
  })

  test("an escaped line is literal even where the same line would be a malformed tag", () => {
    const text = lf("Shared.", claudeOpen, "Claude.", close, "\\<acf-model>", "\\</acf-model")
    expect(run(text, other).system).toBe(lf("Shared.", "<acf-model>", "</acf-model"))
    // Control: without the escape the lines are malformed tags.
    expect(where(failure(lf("Shared.", "<acf-model>")))).toEqual({ reason: "malformed", line: 2 })
    expect(where(failure(lf("Shared.", claudeOpen, "Claude.", "</acf-model")))).toEqual({
      reason: "malformed",
      line: 4,
    })
  })
})

describe("ProfileSystem.compile: validation", () => {
  test("an unclosed section names the line that opened it, whatever the model", () => {
    const text = lf("Shared.", claudeOpen, "Claude.")
    const error = failure(text, claude, { source: "roles/associate.md" })
    expect(error).toBeInstanceOf(ProfileSystem.CompileError)
    expect(error.source).toBe("roles/associate.md")
    expect(where(error)).toEqual({ reason: "unclosed", line: 2 })
    expect(error.message).toContain("roles/associate.md:2")
    expect(where(failure(text, other))).toEqual({ reason: "unclosed", line: 2 })
    // Control: closed, the same text compiles.
    expect(run(text + lf(close)).system).toBe(lf("Shared.", "Claude."))
  })

  test("a closing tag with no open section names its own line, also after a complete section", () => {
    expect(where(failure(lf("Shared.", close, "Tail.")))).toEqual({ reason: "unopened", line: 2 })
    expect(where(failure(lf("Shared.", claudeOpen, "Claude.", close, close)))).toEqual({
      reason: "unopened",
      line: 5,
    })
  })

  test("sections do not nest", () => {
    expect(where(failure(lf("Shared.", claudeOpen, "A.", solOpen, "B.", close, close)))).toEqual({
      reason: "nested",
      line: 4,
    })
    // Control: back-to-back sections are fine.
    const text = lf("Shared.", claudeOpen, "A.", close, solOpen, "B.", close)
    expect(run(text, claude).system).toBe(lf("Shared.", "A."))
    expect(run(text, sol).system).toBe(lf("Shared.", "B."))
  })

  test.each([
    "<acf-model>",
    "<acf-model ids>",
    "<acf-model ids=anthropic/opus-5-5>",
    "<acf-model ids='anthropic/opus-5-5'>",
    '<acf-model id="anthropic/opus-5-5">',
    '<acf-model ids="anthropic/opus-5-5"',
    '<acf-model ids="anthropic/opus-5-5>',
    '<acf-model ids="anthropic/opus-5-5"/>',
    '<acf-model ids="anthropic/opus-5-5">>',
    '<acf-model ids="anthropic/opus-5-5"> trailing words',
    '<acf-model ids="anthropic/opus-5-5" extra="x">',
  ])("refuses a malformed opening line, for every model: %s", (bad) => {
    const text = lf("Shared.", bad, "Claude.", close)
    expect(where(failure(text, claude))).toEqual({ reason: "malformed", line: 2 })
    expect(where(failure(text, other))).toEqual({ reason: "malformed", line: 2 })
  })

  test.each(["</acf-model", "</acf-model>>", "</acf-model> trailing words", "</acf-model foo>", "</acf-model/>"])(
    "refuses a malformed closing line: %s",
    (bad) => {
      expect(where(failure(lf("Shared.", claudeOpen, "Claude.", bad)))).toEqual({ reason: "malformed", line: 4 })
    },
  )

  test("a malformed line refuses even inside a section the model would not receive", () => {
    expect(where(failure(lf("Shared.", solOpen, "<acf-model>", close), claude))).toEqual({
      reason: "malformed",
      line: 3,
    })
  })

  test.each([
    "",
    "  ",
    "opus-5-5",
    "/opus-5-5",
    "anthropic/",
    "anthropic/opus-5-5#max",
    "anthropic/opus-5-5 openai",
    "anthropic/*",
    "anthropic/opus-?",
    "*/opus-5-5",
  ])('refuses ids="%s", which is not a list of provider/model keys', (ids) => {
    const text = lf("Shared.", `<acf-model ids="${ids}">`, "Claude.", close)
    expect(where(failure(text, claude))).toEqual({ reason: "selector", line: 2 })
  })

  test("names the invalid selector, not its valid neighbours", () => {
    const error = failure(lf("Shared.", '<acf-model ids="anthropic/opus-5-5 openai">', "Claude.", close))
    expect(error.message).toContain('"openai"')
    expect(error.message).not.toContain('"anthropic/opus-5-5"')
  })

  test("a tagged role needs non-whitespace unconditional text, whichever model is asked", () => {
    for (const text of [
      lf(claudeOpen, "Claude.", close),
      lf("", "  ", claudeOpen, "Claude.", close, "\t"),
      crlf("", claudeOpen, "Claude.", close, " "),
      lf(claudeOpen, "Claude.", close, solOpen, "Sol.", close),
      lf(claudeOpen, `\\${claudeOpen}`, close),
    ]) {
      for (const model of [claude, sol, other]) {
        expect(where(failure(text, model))).toEqual({ reason: "unconditional", line: undefined })
      }
    }
    // Control: one non-whitespace character outside the sections is enough.
    expect(run(lf(".", claudeOpen, "Claude.", close), claude).system).toBe(lf(".", "Claude."))
    expect(run(lf(".", claudeOpen, "Claude.", close), other).system).toBe(lf("."))
  })

  test("reports the first problem in line order", () => {
    expect(where(failure(lf("Shared.", close, "More.", "<acf-model>")))).toEqual({ reason: "unopened", line: 2 })
    expect(where(failure(lf("Shared.", "<acf-model>", "More.", close)))).toEqual({ reason: "malformed", line: 2 })
    // An unclosed section swallows the text after it, so the missing close is reported, not a lack of shared text.
    expect(where(failure(lf(claudeOpen, "Claude.")))).toEqual({ reason: "unclosed", line: 1 })
  })
})

describe("ProfileSystem.compile: selector diagnostics", () => {
  // The local definitions the caller read, disabled and fallback ones included.
  const models = new Set(["anthropic/opus-5-5", "anthropic/opus-5", "openai/gpt-6.1-sol", "opencode-go/glm-5.3-flash"])
  const source = "associate.md"
  // Lines: 2 and 6 are opening tags.
  const typos = lf(
    "Shared.",
    '<acf-model ids="anthropic/opus-5-5 anthropic/opus-4">',
    "A.",
    close,
    "Mid.",
    '<acf-model ids="nope/none openai/gpt-6.1-sol nope/none">',
    "B.",
    close,
  )

  test("stays quiet for selectors that are local definitions, whatever the operation model", () => {
    expect(run(role, claude, { source, models }).diagnostics).toEqual([])
    // A disabled definition is still a definition, and its section is removed for a model it does not name.
    const disabled = lf("Shared.", '<acf-model ids="opencode-go/glm-5.3-flash">', "GLM.", close)
    expect(run(disabled, claude, { source, models })).toEqual({ system: lf("Shared."), diagnostics: [] })
  })

  test("warns with source, line and key for a selector no local definition has, and still compiles the text", () => {
    const result = run(typos, claude, { source, models })
    expect(result.diagnostics).toEqual([
      { type: "unknown-selector", source, line: 2, key: "anthropic/opus-4" },
      { type: "unknown-selector", source, line: 6, key: "nope/none" },
    ])
    // The unknown selector does not disturb the known one beside it, nor the other sections.
    expect(result.system).toBe(lf("Shared.", "A.", "Mid."))
    expect(run(typos, sol, { source, models }).system).toBe(lf("Shared.", "Mid.", "B."))
    // Control: once the catalog has those keys, nothing is reported.
    const complete = new Set([...models, "anthropic/opus-4", "nope/none"])
    expect(run(typos, claude, { source, models: complete }).diagnostics).toEqual([])
  })

  test("a missing catalog is unverified, not unknown", () => {
    const unverified = run(typos, claude, { source })
    expect(unverified.system).toBe(lf("Shared.", "A.", "Mid."))
    expect(unverified.diagnostics).toEqual([
      { type: "unverified-selector", source, line: 2, key: "anthropic/opus-5-5" },
      { type: "unverified-selector", source, line: 2, key: "anthropic/opus-4" },
      { type: "unverified-selector", source, line: 6, key: "nope/none" },
      { type: "unverified-selector", source, line: 6, key: "openai/gpt-6.1-sol" },
    ])
    // Control: a catalog that is supplied but empty is verified, and finds every key unknown.
    const empty = run(typos, claude, { source, models: new Set() })
    expect(empty.diagnostics.map((item) => item.type)).toEqual([
      "unknown-selector",
      "unknown-selector",
      "unknown-selector",
      "unknown-selector",
    ])
  })

  test("wildcard syntax refuses even when supplied as a configured key or with an unverified catalog", () => {
    const text = lf("Shared.", '<acf-model ids="anthropic/*">', "Claude.", close)
    expect(where(failure(text, claude, { source, models }))).toEqual({ reason: "selector", line: 2 })
    expect(where(failure(text, claude))).toEqual({ reason: "selector", line: 2 })
    expect(where(failure(text, claude, { models: new Set(["anthropic/*"]) }))).toEqual({ reason: "selector", line: 2 })
  })

  test("describes the text, not the operation model", () => {
    const expected = run(typos, claude, { source, models }).diagnostics
    expect(expected).toHaveLength(2)
    expect(run(typos, sol, { source, models }).diagnostics).toEqual(expected)
    expect(run(typos, other, { source, models }).diagnostics).toEqual(expected)
  })

  test("counts physical lines under CRLF and carries no source when none is given", () => {
    const text = crlf("Shared.", "", '<acf-model ids="nope/none">', "Body.", close)
    const diagnostics = run(text, claude, { models }).diagnostics
    expect(diagnostics).toEqual([{ type: "unknown-selector", line: 3, key: "nope/none" }])
    expect(diagnostics[0].source).toBeUndefined()
  })
})

describe("ProfileSystem.compile: purity", () => {
  test("tag detection shares the compiler grammar, including ordinary Windows UTF-8 BOM files", () => {
    expect(ProfileSystem.tagged(role)).toBe(true)
    expect(ProfileSystem.tagged(lf("Shared.", "<acf-model>"))).toBe(true)
    expect(ProfileSystem.tagged(lf("Shared.", `\\${claudeOpen}`))).toBe(false)
    expect(ProfileSystem.tagged(undefined)).toBe(false)
    expect(ProfileSystem.tagged(" \t\r\n")).toBe(false)
    expect(ProfileSystem.tagged("\uFEFF" + lf(claudeOpen, "Claude.", close, "Shared."))).toBe(true)
    expect(run("\uFEFF" + lf(claudeOpen, "Claude.", close, "Shared.")).system).toBe(lf("Claude.", "Shared."))
    expect(run("\uFEFFordinary role").system).toBe("\uFEFFordinary role")
  })

  test("repeated calls do not depend on earlier calls", () => {
    const outcomes = () => [
      run(role, claude).system,
      run(role, other).system,
      run(lf("plain")).system,
      run(role, sol, { models: new Set(["openai/gpt-6.1-sol"]) }).diagnostics.length,
      where(failure(lf("Shared.", "<acf-model>"))),
      where(failure(lf(claudeOpen, "Claude.", close))),
    ]
    const first = outcomes()
    expect(outcomes()).toEqual(first)
    expect(outcomes()).toEqual(first)
  })

  test("does not change the catalog it is given", () => {
    const models = new Set(["anthropic/opus-5-5"])
    run(role, claude, { models })
    expect([...models]).toEqual(["anthropic/opus-5-5"])
  })
})
