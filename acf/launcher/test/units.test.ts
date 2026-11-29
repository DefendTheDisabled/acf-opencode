import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Database } from "bun:sqlite"
import { internal } from "../launcher.ts"
import { dir, WIN } from "./helpers.ts"

const set = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, "hash"]))
const state = (fresh = false) => ({ schema: 1, fresh_db: fresh, migrated: [], slots: {} }) as any

function db(home: string, setup: (db: Database) => void) {
  fs.mkdirSync(path.join(home, "data"), { recursive: true })
  const file = path.join(home, "data", "acf.db")
  const handle = new Database(file, { create: true })
  setup(handle)
  handle.close()
  return file
}
const ledger = (...ids: string[]) => (handle: Database) => {
  handle.exec("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)")
  for (const id of ids) handle.query("INSERT INTO migration VALUES (?, 1)").run(id)
}

describe("T-PLAN the database plan", () => {
  test("a fresh home whose database never existed boots; the build creates it", () => {
    const L = internal.layout(dir("plan-fresh"))
    expect(internal.plan(L, state(true), set("a"))).toEqual({ kind: "boot", fresh: true })
  })
  test("a missing database after one existed refuses", () => {
    const L = internal.layout(dir("plan-missing"))
    const outcome = internal.plan(L, state(false), set("a"))
    expect(outcome.kind).toBe("refuse")
    expect((outcome as any).reason).toContain("database missing")
  })
  test("orphan sidecars refuse even in a fresh home", () => {
    const home = dir("plan-sidecar")
    fs.mkdirSync(path.join(home, "data"))
    fs.writeFileSync(path.join(home, "data", "acf.db-wal"), "")
    expect(internal.plan(internal.layout(home), state(true), set("a")).kind).toBe("refuse")
  })
  test("a database without a migration table refuses", () => {
    const home = dir("plan-drizzle")
    db(home, (handle) => handle.exec("CREATE TABLE session (id TEXT)"))
    const outcome = internal.plan(internal.layout(home), state(), set("a"))
    expect(outcome.kind).toBe("refuse")
    expect((outcome as any).reason).toContain("no migration table")
  })
  test("equal sets boot; a superset build migrates; a newer or divergent ledger refuses by name", () => {
    const home = dir("plan-sets")
    db(home, ledger("a", "b"))
    const L = internal.layout(home)
    expect(internal.plan(L, state(), set("a", "b"))).toEqual({ kind: "boot" })
    expect(internal.plan(L, state(), set("a", "b", "c"))).toEqual({ kind: "migrates", ids: ["c"] })
    const newer = internal.plan(L, state(), set("a")) as any
    expect(newer.kind).toBe("refuse")
    expect(newer.reason).toContain("b")
    const divergent = internal.plan(L, state(), set("a", "c")) as any
    expect(divergent.kind).toBe("refuse")
    expect(divergent.reason).toContain("(b)")
    expect(divergent.reason).toContain("(c)")
  })
  test("a database reached through a symbolic link refuses; so does a dangling one", () => {
    const home = dir("plan-link")
    fs.mkdirSync(path.join(home, "data"))
    const real = path.join(home, "real.db")
    const handle = new Database(real, { create: true })
    ledger("a")(handle)
    handle.close()
    try {
      fs.symlinkSync(real, path.join(home, "data", "acf.db"), "file")
    } catch (error: any) {
      if (WIN && error.code === "EPERM") return // symbolic links need Developer Mode on Windows; qualification covers it
      throw error
    }
    expect(internal.plan(internal.layout(home), state(), set("a")).kind).toBe("refuse")
    fs.rmSync(real)
    expect(internal.plan(internal.layout(home), state(true), set("a")).kind).toBe("refuse")
  })
})

describe("migration parsing", () => {
  test("calibration: the fork's migration.gen.ts gives each id equal to its file stem", () => {
    const root = path.resolve(import.meta.dir, "..", "..", "..")
    const gen = path.join(root, "packages", "core", "src", "database", "migration.gen.ts")
    if (!fs.existsSync(gen)) return
    const result = internal.parseMigrations((rel) => {
      try {
        return fs.readFileSync(path.join(root, ...rel.split("/")), "utf8")
      } catch {
        return undefined
      }
    })
    const ids = Object.keys(result)
    expect(ids.length).toBeGreaterThanOrEqual(59)
    expect(ids).toContain("20261024175301_drop_session_allowance")
  })
  const gen = (body: string) => `import type { X } from "./migration.js"\n${body}`
  const file = (id: string) => `const migration = {\n  id: "${id}",\n  up() {},\n}\n`
  const reader = (files: Record<string, string>) => (rel: string) => files[rel]
  const G = "packages/core/src/database/migration.gen.ts"
  const M = (id: string) => `packages/core/src/database/migration/${id}.ts`
  test("CRLF line endings do not change the hash", () => {
    const a = internal.parseMigrations(reader({ [G]: gen('import m00 from "./migration/x.js"\nexport const migrations = [\n  m00,\n]\n'), [M("x")]: file("x") }))
    const b = internal.parseMigrations(reader({ [G]: gen('import m00 from "./migration/x.js"\r\nexport const migrations = [\r\n  m00,\r\n]\r\n'), [M("x")]: file("x").replace(/\n/g, "\r\n") }))
    expect(a).toEqual(b)
  })
  test("any doubt refuses: an id that differs from its stem, a missing file, a list that does not match its imports", () => {
    expect(() => internal.parseMigrations(reader({ [G]: gen('import m00 from "./migration/x.js"\nexport const migrations = [m00]\n'), [M("x")]: file("y") }))).toThrow()
    expect(() => internal.parseMigrations(reader({ [G]: gen('import m00 from "./migration/x.js"\nexport const migrations = [m00]\n') }))).toThrow()
    expect(() => internal.parseMigrations(reader({ [G]: gen('import m00 from "./migration/x.js"\nexport const migrations = [m00, m01]\n'), [M("x")]: file("x") }))).toThrow()
    expect(() => internal.parseMigrations(reader({ [G]: "export const migrations = []\n" }))).toThrow()
  })
})

describe("small rules", () => {
  test("an empty migration table refuses (OpenCode would seed it from an older format)", () => {
    const home = dir("plan-empty")
    db(home, ledger())
    const outcome = internal.plan(internal.layout(home), state(), set("a")) as any
    expect(outcome.kind).toBe("refuse")
    expect(outcome.reason).toContain("empty migration table")
  })
  test("one migration file imported under two names refuses", () => {
    const G = "packages/core/src/database/migration.gen.ts"
    const files: Record<string, string> = {
      [G]: 'import m00 from "./migration/x.js"\nimport m01 from "./migration/x.js"\nexport const migrations = [m00, m01]\n',
      "packages/core/src/database/migration/x.ts": 'const migration = { id: "x" }\n',
    }
    expect(() => internal.parseMigrations((rel) => files[rel])).toThrow("two names")
  })
  test("alive: this process is running; an unused process id is not", () => {
    expect(internal.alive(process.pid)).toBe(true)
    expect(internal.alive(4_000_000)).toBe(false)
  })
  test("strict arguments: unknown flags, a value taken from the next flag and extra positionals refuse", () => {
    const spec = { flags: ["--yes"], values: ["--note"], positional: 1, usage: "usage" }
    expect(internal.parseArgs(["ref", "--note", "n", "--yes"], spec)).toEqual({ flags: new Set(["--yes"]), values: { "--note": "n" }, positional: ["ref"] })
    expect(() => internal.parseArgs(["ref", "--note", "--yes"], spec)).toThrow("--note needs a value")
    expect(() => internal.parseArgs(["ref", "--bogus"], spec)).toThrow("unknown option --bogus")
    expect(() => internal.parseArgs(["ref", "other"], spec)).toThrow("usage")
    expect(() => internal.parseArgs(["ref", "--note"], spec)).toThrow("needs a value")
  })
  test("cmdRefusal names the characters at fault and the way round them", () => {
    const os = require("node:os") as typeof import("node:os")
    const amp = internal.cmdRefusal("the home folder", "C:\\R&D\\acf", "Choose another.", true)
    expect(amp).toContain('contains "&"')
    expect(amp).toContain("Choose another.")
    expect(internal.cmdRefusal("the home folder", "C:\\caf\u00e9 50%\\acf", "x", true)).toContain('contains "%", "\u00e9"')
    // Inside the profile folder only the part below it counts for letters; cmd's own characters count anywhere.
    expect(internal.cmdRefusal("the home folder", path.join(os.homedir(), "caf\u00e9"), "x", true)).toContain('contains "\u00e9"')
    // Each caller's rule: the home's rejects cmd's own characters in the profile folder too; Bun's path's does not.
    if (!WIN) return
    const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }
    const profile = path.join(path.parse(process.cwd()).root, "R&D user")
    process.env.USERPROFILE = profile
    process.env.HOME = profile
    try {
      const file = path.join(profile, "caf\u00e9", "bun")
      expect(internal.cmdRefusal("Bun's path", file, "x", false)).toContain('contains "\u00e9":')
      expect(internal.cmdRefusal("the home folder", file, "x", true)).toContain('contains "&", "\u00e9":')
    } finally {
      for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value)
    }
  })

  test("cmdPath: plain paths pass, the profile prefix becomes %USERPROFILE%, characters cmd would change refuse", () => {
    const os = require("node:os") as typeof import("node:os")
    expect(internal.cmdPath("C:\\tools\\bun.exe")).toBe("C:\\tools\\bun.exe")
    expect(internal.cmdPath(path.join(os.homedir(), "acf-oc-home"))).toBe(`%USERPROFILE%${path.sep}acf-oc-home`)
    expect(internal.cmdPath("C:\\a%b")).toBeUndefined()
    expect(internal.cmdPath("C:\\a&b")).toBeUndefined()
    expect(internal.cmdPath("C:\\café")).toBeUndefined()
    expect(internal.cmdPath(path.join(os.homedir(), "café"))).toBeUndefined()
  })

  test("the home path refusal names a private folder, not a drive root, as the way round", () => {
    expect(internal.HOME_PATH_REMEDY).toContain("only your account can read and change")
    expect(internal.HOME_PATH_REMEDY).not.toMatch(/for example [A-Z]:\\/)
  })
})

describe("Windows command lines", () => {
  test("a line starting with white space has an empty program name", () => {
    expect(internal.splitWindows(' "a b" c')).toEqual(["", "a b", "c"])
  })
  test("CommandLineToArgvW rules", () => {
    expect(internal.splitWindows('"C:\\Program Files\\bun.exe" --cwd "C:\\a b\\cli" C:\\x\\index.ts serve --service')).toEqual([
      "C:\\Program Files\\bun.exe",
      "--cwd",
      "C:\\a b\\cli",
      "C:\\x\\index.ts",
      "serve",
      "--service",
    ])
    expect(internal.splitWindows('bun a\\\\"b c" d\\e "f\\"g" h""i')).toEqual(["bun", "a\\b c", "d\\e", 'f"g', "hi"])
  })
  test("a process uses a slot when an argument is the slot's folder itself or inside it (a package install names the folder)", () => {
    const L = internal.layout(WIN ? "C:\\h" : "/h")
    const slot = path.join(L.slots, "b")
    expect(internal.uses(L, { pid: 1, argv: ["bun", "install", "--cwd", slot, "--frozen-lockfile"] }, slot)).toBe(true)
    expect(internal.uses(L, { pid: 1, argv: ["bun", "install", "--cwd", slot + path.sep] }, slot)).toBe(true)
    expect(internal.uses(L, { pid: 1, argv: ["bun", path.join(slot, "x.ts")] }, slot)).toBe(true)
    expect(internal.uses(L, { pid: 1, argv: ["bun", "install", "--cwd", slot + "x"] }, slot)).toBe(false)
    expect(internal.uses(L, { pid: 1, argv: ["bun", "install"] }, slot)).toBe(false)
  })
  test("a slot's entry is matched as a whole argument, never as text inside one", () => {
    const L = internal.layout(WIN ? "C:\\h" : "/h")
    const entry = path.join(L.slots, "a", "packages", "cli", "src", "index.ts")
    expect(internal.role(L, { pid: 1, argv: ["bun", entry, "serve", "--service"] })).toEqual({ slot: "a", service: true })
    expect(internal.role(L, { pid: 1, argv: ["bun", entry, "C:\\p"] })).toEqual({ slot: "a", service: false })
    expect(internal.role(L, { pid: 1, argv: ["bun", `--x=${entry}`, "serve", "--service"] })).toBeUndefined()
    expect(internal.role(L, { pid: 1, argv: ["bun", entry + ".bak", "serve", "--service"] })).toBeUndefined()
  })
})

describe("command output", () => {
  test("a failed command reports the error's own lines, not the stack frames after them", async () => {
    const script = 'console.error("Error: the service did not start\\n    at ensure (service.ts:49:30)\\n    at start (start.ts:10:10)"); process.exit(1)'
    const result = await internal.command([process.execPath, "-e", script], { PATH: process.env.PATH ?? "" }, 20_000)
    expect(result.code).toBe(1)
    expect(result.err).toBe("Error: the service did not start")
    const frames = 'console.error("    at ensure (service.ts:49:30)"); process.exit(1)'
    expect((await internal.command([process.execPath, "-e", frames], { PATH: process.env.PATH ?? "" }, 20_000)).err).toBe("at ensure (service.ts:49:30)")
  })
})

describe("the command OpenCode reads from acf's arguments", () => {
  test("the first positional argument, after options and the values of OpenCode's root options that take one", () => {
    const cases: [string[], string | undefined][] = [
      [["upgrade"], "upgrade"],
      [["update", "1.2.3"], "update"],
      [["--print-logs", "--continue", "upgrade"], "upgrade"],
      [["--server", "http://127.0.0.1:1", "upgrade"], "upgrade"],
      [["--server=http://127.0.0.1:1", "update"], "update"],
      [["--session", "ses_x", "upgrade"], "upgrade"],
      [["-s", "ses_x", "update"], "update"],
      [["-cs", "ses_x", "upgrade"], "upgrade"],
      [["-s=ses_x", "upgrade"], "upgrade"],
      [["--log-level", "debug", "upgrade"], "upgrade"],
      [["--prompt", "upgrade"], undefined],
      [["--prompt", "upgrade", "models"], "models"],
      [["--", "upgrade"], undefined],
      [["-", "upgrade"], "-"],
      [["-3", "upgrade"], "-3"],
      [["models"], "models"],
      [[], undefined],
    ]
    for (const [args, named] of cases) expect(internal.openCodeCommand(args), args.join(" ")).toBe(named)
  })

  // The list in the launcher is OpenCode's: if an upstream merge gives the root command another option that takes a
  // value, an `acf --that-option <value> upgrade` would otherwise get past the refusal.
  test("the root options that take a value are the ones OpenCode's command definitions give the root command", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "..", "..", "..", "packages", "cli", "src", "commands", "commands.ts"), "utf8")
    const start = source.indexOf("const Root = Spec.make(")
    const root = source.slice(start, source.indexOf("commands: [", start))
    expect(start, "commands.ts defines Root").toBeGreaterThan(-1)
    const long: string[] = []
    const short: string[] = []
    // Every flag that is not Boolean takes a value. The global settings are declared before Root, which uses them.
    // `Flag` must stand alone: GlobalFlag.Setting("print-logs") names a setting, not the flag's type.
    for (const text of [source.slice(0, start), root]) {
      let valued = false
      for (const match of text.matchAll(/(?<!\w)Flag\.withAlias\("(\w)"\)|(?<!\w)Flag\.([A-Z]\w*)\("([\w-]+)"/g)) {
        if (match[1] !== undefined) {
          if (valued) short.push(match[1])
          continue
        }
        valued = match[2] !== "Boolean"
        if (valued) long.push(match[3])
      }
    }
    const builtIn = ["log-level", "completions"]
    expect([...new Set(long)].sort()).toEqual(internal.VALUED_LONG.filter((name) => !builtIn.includes(name)).sort())
    expect([...new Set(short)].sort()).toEqual([...internal.VALUED_SHORT].sort())
  })
})

test("a home path with the start of an {env:...} or {file:...} reference is refused, closed or not", () => {
  for (const home of ["/h/x{env:y}", "/h/x{env:y", "/h/x{file:y"]) expect(() => internal.homeReferences(home), home).toThrow(internal.Stop)
  for (const home of ["/h/x{y}", "/h/x{envy}", "/h/{dir}"]) expect(() => internal.homeReferences(home), home).not.toThrow()
})
