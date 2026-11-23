// CP-ocp-115: N's fixture filesystem changes (a home renamed, an alias link, a database's second name) are journaled
// before their effect and exactly undone by the case or by close(), or held and reported; never forced, deleted or
// written over. Synthetic stopped homes in a temporary root; no process runs.
import { expect, test } from "bun:test"
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Homes } from "./home"
import { canonical, canonicalDatabase, entry, registerSecondName, releaseSecondName, type Run } from "./manifest"
import { thenCleanup } from "./n-suites"

const windows = process.platform === "win32"

async function fixture() {
  const parent = await canonical(await mkdtemp(path.join(os.tmpdir(), "cp115-changes-")), "folder")
  const root = path.join(parent, "FixtureRun")
  await mkdir(path.join(root, "private"), { recursive: true })
  const run = {
    root, build: path.join(parent, "FixtureBuild"), bun: process.execPath,
    privateDir: path.join(root, "private"), vault: path.join(root, "Vault"), channel: "local", id: "FixtureRunID",
    path: [path.dirname(process.execPath)], systemRoot: windows ? process.env.SystemRoot : undefined,
    ports: { a: 17231, b: 17232, model: 17233 },
  } as unknown as Run
  const homes = new Homes(run)
  const a = await homes.create("FixtureA", 17231, {})
  const b = await homes.create("FixtureB", 17232, {})
  for (const home of [a, b]) await writeFile(home.roots.database, "FixtureDatabase")
  const journal = async () => (await readFile(path.join(run.privateDir, "fixture-changes.jsonl"), "utf8").catch(() => ""))
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as { seq: number; kind: string; phase: string; detail?: string })
  return { parent, run, homes, a, b, journal }
}

async function using(use: (made: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const made = await fixture()
  try {
    await use(made)
  } finally {
    await rm(made.parent, { recursive: true, force: true })
  }
}

const names = async (root: string) => (await readdir(root)).filter((name) => name.startsWith("Fixture") || name.startsWith("fixture")).sort()

test("a database's second name needs two distinct resolved names of one file; same path, case alias and another file fail", async () => {
  await using(async ({ a }) => {
    const database = a.roots.database
    const second = path.join(path.dirname(database), "Fixture-second.db")
    // The reviewer's case: the database named twice, while an unregistered other link exists, is not two names.
    const other = path.join(path.dirname(database), "Fixture-other.db")
    await link(database, other)
    await expect(registerSecondName(database, database)).rejects.toThrow("distinct")
    await rm(other)
    // A case alias of the database's own name (Windows: the same name; Linux: no such file) is not a second name.
    await expect(registerSecondName(database, path.join(path.dirname(database), "fixture.db"))).rejects.toThrow()
    // Another file beside it is not a name of the database.
    await writeFile(second, "FixtureDatabase")
    await expect(registerSecondName(database, second)).rejects.toThrow("one other name")
    await rm(second)
    // The valid pair: a real link, exactly two names.
    await link(database, second)
    await registerSecondName(database, second)
    expect(await canonicalDatabase(database)).toBe(database)
    releaseSecondName(database)
  })
})

test("the second name is journaled before it exists and removed exactly; a failed naming removes only its own link", async () => {
  await using(async ({ homes, b, journal }) => {
    const second = await homes.nameDatabase(b)
    expect((await lstat(second)).nlink).toBe(2)
    expect((await homes.unnameDatabase(b))).toBe(b.roots.database)
    expect(await entry(second)).toBeUndefined()
    expect((await journal()).map((line) => `${line.kind}:${line.phase}`)).toEqual(["second-name:planned", "second-name:made", "second-name:undone"])
    // A name the run did not make already present: refused before any effect or journal entry; the stranger's stays.
    const third = path.join(path.dirname(b.roots.database), "Fixture-third.db")
    await link(b.roots.database, third)
    await expect(homes.nameDatabase(b)).rejects.toThrow("one link")
    expect(await entry(second)).toBeUndefined()
    expect((await lstat(third)).nlink).toBe(2)
    expect((await journal()).length).toBe(3)
    await expect(homes.unnameDatabase(b)).rejects.toThrow("No owned second name")
  })
})

test("a rename and its undo: the folder object, its first name and the original service config bytes come back", async () => {
  await using(async ({ run, homes, a, journal }) => {
    const original = await readFile(a.serviceConfig, "utf8")
    const { ino } = await lstat(a.roots.home, { bigint: true })
    for (const name of ["FixtureMoved", "fixtureA"]) {
      const renamed = await homes.renameHome(a, name)
      expect(await realpath(renamed.roots.home)).toBe(renamed.roots.home)
      expect((await lstat(renamed.roots.home, { bigint: true })).ino).toBe(ino)
      expect(JSON.parse(await readFile(renamed.serviceConfig, "utf8")).env.OPENCODE_DB).toBe(renamed.roots.database)
      // Renaming back to the first name is the exact undo, and returns the very original home.
      expect(await homes.renameHome(renamed, "FixtureA")).toBe(a)
      expect(await realpath(a.roots.home)).toBe(a.roots.home)
      expect(await readFile(a.serviceConfig, "utf8")).toBe(original)
      expect(await names(run.root)).toEqual(["FixtureA", "FixtureB"])
    }
    const phases = (await journal()).map((line) => `${line.kind}:${line.phase}`)
    expect(phases.filter((phase) => phase === "rename:undone").length).toBe(2)
    // Into a distinct object's name, never: B's folder is not A's.
    await expect(homes.renameHome(a, "FixtureB")).rejects.toThrow("not free")
    await expect(homes.renameHome(a, windows ? "fixtureb" : "FixtureB")).rejects.toThrow("not free")
  })
})

test("close() undoes every open change newest first: rename back, alias link removed, second name removed", async () => {
  await using(async ({ run, homes, a, b, journal }) => {
    await homes.renameHome(a, "FixtureMoved")
    const alias = await homes.aliasHome(b, "FixtureAlias")
    await homes.nameDatabase(b)
    expect(await homes.close()).toEqual([])
    expect(await names(run.root)).toEqual(["FixtureA", "FixtureB"])
    expect(await entry(alias.roots.home)).toBeUndefined()
    expect((await lstat(b.roots.database)).nlink).toBe(1)
    // The alias's target survived its link's removal.
    expect(await readFile(b.roots.database, "utf8")).toBe("FixtureDatabase")
    expect((await journal()).filter((line) => line.phase === "undone").map((line) => line.kind))
      .toEqual(["second-name", "alias", "rename"])
  })
})

test("close() holds what is not as its change left it, writes over and moves nothing, and reports each", async () => {
  await using(async ({ run, homes, a, journal }) => {
    const renamed = await homes.renameHome(a, "FixtureMoved")
    // A distinct folder now holds the first name: the renamed folder is never moved onto it.
    await mkdir(a.roots.home)
    const unresolved = await homes.close()
    expect(unresolved.length).toBe(1)
    expect(unresolved[0]!.reason).toContain("Fixture rename held")
    expect(await readdir(a.roots.home)).toEqual([])
    expect(await names(run.root)).toEqual(["FixtureA", "FixtureB", "FixtureMoved"])
    expect(JSON.parse(await readFile(renamed.serviceConfig, "utf8")).env.OPENCODE_DB).toBe(renamed.roots.database)
    expect((await journal()).at(-1)?.phase).toBe("held")
  })
})

test("a changed service config is held too: the rename's undo writes only over exactly what it wrote", async () => {
  await using(async ({ run, homes, a }) => {
    const renamed = await homes.renameHome(a, "FixtureMoved")
    await writeFile(renamed.serviceConfig, "{}\n")
    const unresolved = await homes.close()
    expect(unresolved.length).toBe(1)
    expect(unresolved[0]!.reason).toContain("service config is not what the rename wrote")
    // Held where it is: nothing moved and the changed file is untouched.
    expect(await names(run.root)).toEqual(["FixtureB", "FixtureMoved"])
    expect(await readFile(renamed.serviceConfig, "utf8")).toBe("{}\n")
  })
})

test("a case's cleanup never hides the case's own failure, and does fail a case that passed", async () => {
  const ok = async () => "ok"
  const broken = async () => {
    throw new Error("FixtureCleanup")
  }
  expect(await thenCleanup(ok, async () => "value")).toBe("value")
  await expect(thenCleanup(broken, async () => "value")).rejects.toThrow("FixtureCleanup")
  await expect(thenCleanup(broken, async () => {
    throw new Error("FixtureCase")
  })).rejects.toThrow("FixtureCase")
})
