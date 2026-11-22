import { expect, test } from "bun:test"
import { pathAt, type PathFlavor } from "../../src/ui/path-at"

// Clicks the character `shift` places after the start of `needle`.
const at = (text: string, needle: string, flavor: PathFlavor = "win32", shift = 1) =>
  pathAt(text, text.indexOf(needle) + shift, flavor)

test("bare Windows path with trailing sentence punctuation", () => {
  const text = "Wrote it to C:\\work\\notes\\click\\report.md. Next, the tests."
  expect(at(text, "report")?.candidates.at(-1)).toBe("C:\\work\\notes\\click\\report.md")
  expect(at(text, "report")?.candidates).toHaveLength(4)
  expect(at(text, "C:\\", "win32", 0)).toMatchObject({ start: 12, certain: true })
  // A long paragraph after the path still reaches the short reading, with at most eight readings to check.
  const long = "See C:\\a\\b.txt " + "word ".repeat(200)
  expect(at(long, "b.txt")?.candidates.at(-1)).toBe("C:\\a\\b.txt")
  expect(at(long, "b.txt")?.candidates.length).toBeLessThanOrEqual(8)
})

test("quotes and code spans keep spaces exactly", () => {
  const text = "Run `C:\\Program Files\\Git\\bin\\git.exe` again"
  expect(at(text, "Files")).toEqual({ start: 5, candidates: ["C:\\Program Files\\Git\\bin\\git.exe"], certain: true })
  // A quoted name is read exactly: "_" can end a Windows name, so a missing "report.txt_" is not taken for "report.txt".
  expect(at('"C:/work/notes/report.txt_"', "report")?.candidates).toEqual(["C:/work/notes/report.txt_"])
  // Only a line reference, which a Windows name cannot hold, is also tried without.
  expect(at("`C:\\x\\y.ts:12:5`", "y.ts")?.candidates).toEqual(["C:\\x\\y.ts:12:5", "C:\\x\\y.ts"])
  expect(at('"D:\\data\\x y\\z.csv"', "y")?.candidates).toEqual(["D:\\data\\x y\\z.csv"])
  expect(at("\u201cD:\\x y\\z.csv\u201d, then", "y")?.candidates).toEqual(["D:\\x y\\z.csv"])
  expect(at("'/home/u/My Files/a.txt' ok", "Files", "posix")?.candidates).toEqual(["/home/u/My Files/a.txt"])
})

test("unquoted path with spaces offers longest-first readings that reach the click", () => {
  const text = "Open C:\\Program Files\\Git now"
  expect(at(text, "Prog")?.candidates).toEqual(["C:\\Program Files\\Git now", "C:\\Program Files\\Git", "C:\\Program"])
  expect(at(text, "Files")?.candidates).toEqual(["C:\\Program Files\\Git now", "C:\\Program Files\\Git"])
  // After the first space a miss is likely prose, not a missing file.
  expect(at(text, "now")).toMatchObject({ candidates: ["C:\\Program Files\\Git now"], certain: false })
  // Readings are counted from the click, so a name after eight spaces is still reached.
  const eight = "C:/work/report one two three four five six seven eight.txt"
  expect(at(eight, "eight.txt")?.candidates).toEqual([eight])
  expect(at(eight, "report")?.candidates[0]).toBe(eight)
  // Spaces before the click cannot end a reading that reaches it, so they do not use up the eight.
  const prose = "C:/p q r s t u v w x.txt and more prose here"
  expect(at(prose, "x.txt")?.candidates).toContain("C:/p q r s t u v w x.txt")
  expect(at(eight + " and more words here to pass the limit", "report")?.candidates).toHaveLength(8)
})

test("brackets, line numbers, anchors and forward slashes", () => {
  expect(at("(see C:\\x\\y.md),", "y.md")?.candidates[0]).toBe("C:\\x\\y.md")
  expect(at("at C:\\x\\file (1).txt", "file")?.candidates[0]).toBe("C:\\x\\file (1).txt")
  expect(at("C:\\x\\y.ts:12:5 failed", "y.ts")?.candidates.at(-1)).toBe("C:\\x\\y.ts")
  expect(at("see C:\\x\\y.ts#L12-L20.", "y.ts")?.candidates.at(-1)).toBe("C:\\x\\y.ts")
  expect(at("C:/Users/me/a.txt", "me/a")?.candidates[0]).toBe("C:/Users/me/a.txt")
  expect(at("**C:\\x\\y.md**", "y.md")?.candidates[0]).toBe("C:\\x\\y.md")
  expect(at("C:\\caf\u00e9\\\u4f60\u597d.txt", "\u4f60")?.candidates[0]).toBe("C:\\caf\u00e9\\\u4f60\u597d.txt")
})

test("UNC and device paths are found, so the caller can refuse them", () => {
  expect(at("share at \\\\nas\\media\\tv\\a.mkv ok", "tv")?.candidates.at(-1)).toBe("\\\\nas\\media\\tv\\a.mkv")
  expect(at("\\\\wsl.localhost\\Ubuntu\\home\\u", "home")?.candidates[0]).toBe("\\\\wsl.localhost\\Ubuntu\\home\\u")
  expect(at("\\\\.\\pipe\\x", "pipe")?.candidates[0]).toBe("\\\\.\\pipe\\x")
  expect(at("see //files.example.invalid/share/notes.txt ok", "notes")?.candidates.at(-1)).toBe(
    "//files.example.invalid/share/notes.txt",
  )
  expect(at("// a comment", "comment")).toBeUndefined()
  // "?" cannot appear in a Windows name, so \\?\ paths end before they begin.
  expect(at("\\\\?\\C:\\long\\x.txt", "long")).toBeUndefined()
})

test("text that looks like a path but is not", () => {
  expect(at("https://example.com/C:/x", "C:/")).toBeUndefined()
  expect(at("see https://a.b/c", "a.b")).toBeUndefined() // the "s:/" in https
  expect(at("file:///C:/x/y.txt", "x/y")).toBeUndefined() // a URL; links have their own route
  expect(at("https://example.invalid/?path=C:/work/notes/report.txt", "report")).toBeUndefined()
  expect(at("file:/work/notes/index.html#path=C:/work/notes/report.txt", "report")).toBeUndefined()
  // A drive letter is not a scheme: the second of two listed paths is still a path.
  expect(at("C:/a/x.txt;C:/b/y.txt", "y.txt")?.candidates.at(-1)).toBe("C:/b/y.txt")
  expect(at("(https://a.b/x?f=/home/u/a.txt)", "home", "posix")).toBeUndefined()
  // The same assignment in prose is a path.
  expect(at("set path=C:/work/notes/report.txt now", "report")?.candidates.at(-1)).toBe("C:/work/notes/report.txt")
  expect(at("regex \\\\d+ here", "d+")).toBeUndefined()
  expect(at("ratio 3:4/5", "4/")).toBeUndefined()
  expect(at("plain prose here", "prose")).toBeUndefined()
  expect(at("C: drive", "drive")).toBeUndefined()
  expect(at("the C:\\ root", "C:", "win32", 0)).toBeUndefined() // a bare drive root names no file
  expect(at("%TEMP%\\x\\y.txt", "x\\y")).toBeUndefined() // relative to a variable
  expect(at("src\\ui\\path.ts", "ui")).toBeUndefined() // relative
  expect(at("Wrote C:\\a.txt\nnext line", "next")).toBeUndefined() // never across a line break
  expect(at("C:\\a.txt\tnext", "next")).toBeUndefined()
})

test("POSIX paths", () => {
  expect(at("saved /home/u/reports/q3.xlsx.", "q3", "posix")?.candidates[0]).toBe("/home/u/reports/q3.xlsx")
  expect(at("in ~/notes/a.md", "notes", "posix")?.candidates[0]).toBe("~/notes/a.md")
  // A slash command looks like an absolute path; only the existence check rejects it.
  expect(at("type /compact now", "compact", "posix")?.candidates.at(-1)).toBe("/compact")
  expect(at("see https://a.b/c/d", "c/d", "posix")).toBeUndefined()
  expect(at("and/or 1/2", "or", "posix")).toBeUndefined()
  expect(at("dated 11/21/2026", "21", "posix")).toBeUndefined()
  expect(at("// a comment", "a comment", "posix")).toBeUndefined()
  expect(at("C:\\a\\b.txt", "b.txt", "posix")).toBeUndefined() // each platform reads its own paths
  expect(at("/home/u/a.txt", "a.txt", "win32")).toBeUndefined()
})
