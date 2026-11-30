import { describe, expect, test } from "bun:test"
import { getTableName, is } from "drizzle-orm"
import { SQLiteTable } from "drizzle-orm/sqlite-core"
import path from "path"
import config from "../../drizzle.config"

// ACF's private tables (_acf_*) are created lazily outside upstream's migration chain. drizzle-kit loads every file
// its schema globs match and migrates each SQLite table that file exports, so a private table exported from one of
// them makes `bun script/migration.ts` add it to the chain, and upstream's Linux-only "no ungenerated migrations"
// check fail. This guard reads exports the same way, on every platform.
const core = path.resolve(import.meta.dir, "../..")
const fixtures = path.join(import.meta.dir, "../fixture/private-tables")

async function privateTables(file: string) {
  const module: Record<string, unknown> = await import(file)
  return Object.values(module).flatMap((value) =>
    is(value, SQLiteTable) && getTableName(value).startsWith("_acf_") ? [getTableName(value)] : [],
  )
}

describe("ACF private tables stay outside drizzle-kit's schema", () => {
  test("no file drizzle-kit reads exports an _acf_ table", async () => {
    const globs = [config.schema].flat().filter((glob): glob is string => typeof glob === "string")
    expect(globs.length).toBeGreaterThan(0)
    const files = new Set<string>()
    for (const glob of globs)
      for await (const file of new Bun.Glob(glob.replace(/^\.\//, "")).scan({ cwd: core })) files.add(file)
    expect(files.size).toBeGreaterThan(0)
    const exported: string[] = []
    for (const file of files)
      for (const name of await privateTables(path.join(core, file))) exported.push(`${file}: ${name}`)
    expect(exported).toEqual([])
  })

  test("the check finds exported private tables however they are declared, and nothing else", async () => {
    // Positive controls: the real private-table modules, and fixtures drizzle-kit would migrate.
    expect(await privateTables(path.join(core, "src/acf/context/tables.ts"))).toContain("_acf_context_session")
    expect(await privateTables(path.join(core, "src/acf/interlink/tables.ts"))).toEqual(["_acf_interlink"])
    expect(await privateTables(path.join(core, "src/acf/interlink/user-tasks/tables.ts"))).toEqual(["_acf_user_task"])
    expect(await privateTables(path.join(fixtures, "direct.ts"))).toEqual(["_acf_fixture_direct"])
    expect(await privateTables(path.join(fixtures, "aliased.ts"))).toEqual(["_acf_fixture_aliased"])
    expect(await privateTables(path.join(fixtures, "reexport.ts"))).toEqual(["_acf_fixture_direct"])
    // Negative controls: a public table with a comment quoting a private declaration, and upstream's session schema.
    expect(await privateTables(path.join(fixtures, "comment.ts"))).toEqual([])
    expect(await privateTables(path.join(core, "src/session/sql.ts"))).toEqual([])
  })

  // ACF: CP-ocp-113 (K-T-PRIVATE). K's declarations live in il/peer/tables.ts: the check sees all four, and only the
  // file name keeps them out of drizzle-kit's schema.
  test("K's peer tables are found, and a schema-named file holding them would be reported", async () => {
    const peer = ["_acf_interlink", "_acf_interlink_in", "_acf_interlink_out", "_acf_interlink_scope"]
    expect((await privateTables(path.join(core, "src/acf/interlink/peer/tables.ts"))).toSorted()).toEqual(peer)
    const globs = [config.schema].flat().filter((glob): glob is string => typeof glob === "string")
    const read = (file: string) => globs.some((glob) => new Bun.Glob(glob.replace(/^\.\//, "")).match(file))
    // Confusable negatives: the same directory under the names drizzle-kit reads.
    expect(read("src/acf/interlink/peer/sql.ts")).toBe(true)
    expect(read("src/acf/interlink/peer/tables.sql.ts")).toBe(true)
    expect(read("src/acf/interlink/peer/tables.ts")).toBe(false)
    expect((await privateTables(path.join(fixtures, "peer-reexport.ts"))).toSorted()).toEqual(peer)
  })
})
