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

describe("Windows command lines", () => {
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
  test("a slot's entry is matched as a whole argument, never as text inside one", () => {
    const L = internal.layout(WIN ? "C:\\h" : "/h")
    const entry = path.join(L.slots, "a", "packages", "cli", "src", "index.ts")
    expect(internal.role(L, { pid: 1, argv: ["bun", entry, "serve", "--service"] })).toEqual({ slot: "a", service: true })
    expect(internal.role(L, { pid: 1, argv: ["bun", entry, "C:\\p"] })).toEqual({ slot: "a", service: false })
    expect(internal.role(L, { pid: 1, argv: ["bun", `--x=${entry}`, "serve", "--service"] })).toBeUndefined()
    expect(internal.role(L, { pid: 1, argv: ["bun", entry + ".bak", "serve", "--service"] })).toBeUndefined()
  })
})
