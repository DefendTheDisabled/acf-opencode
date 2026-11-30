// CP-ocp-115: N's fixture filesystem changes (a home renamed, an alias link, a database's second name) are journaled
// before their effect and exactly undone by the case or by close(), or held and reported; never forced, deleted or
// written over. Synthetic stopped homes in a temporary root; no process runs.
import { expect, test } from "bun:test"
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { type Home, Homes } from "./home"
import { canonical, canonicalDatabase, entry, registerSecondName, releaseSecondName, type Run } from "./manifest"
import { modelConfig } from "./model"
import { nativeRootEntries, thenCleanup } from "./n-suites"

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

test("fixture entries inside a home: journaled first, made in order, removed exactly newest first; a taken or outside name is refused", async () => {
  await using(async ({ homes, a, b, journal }) => {
    const at = (...parts: string[]) => path.join(b.roots.home, ...parts)
    const before = await readdir(b.roots.home)
    const made = await homes.fixtureEntries(b, [
      { path: at("xdg-data") }, { path: at("xdg-data", "opencode") }, { path: at("state-alias"), link: b.roots.state },
    ])
    expect((await lstat(at("state-alias"))).isSymbolicLink()).toBe(true)
    expect(await realpath(at("state-alias"))).toBe(await realpath(b.roots.state))
    expect((await journal()).map((line) => [line.kind, line.phase])).toEqual([["entries", "planned"], ["entries", "made"]])
    await homes.removeFixtureEntries(made)
    expect((await readdir(b.roots.home)).sort()).toEqual(before.sort())
    expect(await readdir(b.roots.state)).toBeDefined()
    expect((await journal()).at(-1)?.phase).toBe("undone")
    // Refused before any effect: a name already taken (another case of one on Windows), a path outside the home, a
    // link to a folder outside it, a parent that is a link, a missing parent.
    const refused = async (entries: Parameters<Homes["fixtureEntries"]>[1]) =>
      homes.fixtureEntries(b, entries).then(() => "made", (error: Error) => error.message)
    expect(await refused([{ path: at("data") }])).toContain("not free")
    if (windows) expect(await refused([{ path: at("DATA") }])).toContain("not free")
    expect(await refused([{ path: path.join(a.roots.home, "Fixture-elsewhere") }])).toContain("inside its home")
    expect(await refused([{ path: at("other-alias"), link: a.roots.data }])).toContain("must name a folder inside its home")
    expect(await refused([{ path: at("missing", "inner") }])).not.toBe("made")
    const link = await homes.fixtureEntries(b, [{ path: at("alias"), link: b.roots.state }])
    expect(await refused([{ path: at("alias", "inner") }])).toContain("Linked path")
    await homes.removeFixtureEntries(link)
    expect((await readdir(b.roots.home)).sort()).toEqual(before.sort())
    expect((await journal()).filter((line) => line.phase === "planned").length).toBe(2)
  })
})

test("the native-folder row's own layout is made in one call (a link to a folder made just before it) and removed exactly", async () => {
  await using(async ({ homes, b, journal }) => {
    const before = (await readdir(b.roots.home)).sort()
    const entries = nativeRootEntries(b)
    const made = await homes.fixtureEntries(b, entries)
    for (const item of entries) {
      const info = await lstat(item.path)
      if (item.link === undefined) expect([item.path, info.isDirectory() && !info.isSymbolicLink()]).toEqual([item.path, true])
      else expect([item.path, info.isSymbolicLink(), await realpath(item.path)]).toEqual([item.path, true, await realpath(item.link)])
    }
    await homes.removeFixtureEntries(made)
    expect((await readdir(b.roots.home)).sort()).toEqual(before)
    expect((await journal()).map((line) => line.phase)).toEqual(["planned", "made", "undone"])
    // The same entries with the link before the folder it names: refused before anything exists.
    const at = (...parts: string[]) => path.join(b.roots.home, ...parts)
    const reversed = [{ path: at("alias-elsewhere"), link: at("state", "elsewhere") }, { path: at("state", "elsewhere") }]
    expect(await homes.fixtureEntries(b, reversed).then(() => "made", (error: Error) => error.message))
      .toContain("must name a folder inside its home")
    expect((await readdir(b.roots.home)).sort()).toEqual(before)
    expect(await entry(at("state", "elsewhere"))).toBeUndefined()
  })
})

test("undo re-proves each entry: a replaced folder, or a parent redirected through a link, is held and nothing is removed", async () => {
  await using(async ({ homes, b }) => {
    const at = (...parts: string[]) => path.join(b.roots.home, ...parts)
    // Valid: an intact entry is removed.
    await homes.removeFixtureEntries(await homes.fixtureEntries(b, [{ path: at("intact") }]))
    expect(await entry(at("intact"))).toBeUndefined()
    // A distinct empty folder now at the made name (the made one moved aside, so the two never share an inode).
    const replaced = await homes.fixtureEntries(b, [{ path: at("replaced") }])
    await rename(at("replaced"), at("replaced-original"))
    await mkdir(at("replaced"))
    expect(await homes.removeFixtureEntries(replaced).then(() => "removed", (error: Error) => error.message)).toContain("another object")
    expect([await entry(at("replaced")) !== undefined, await entry(at("replaced-original")) !== undefined]).toEqual([true, true])
    // The made parent swapped for a link to where it now lies: the child's name still reaches the made child, but
    // through a link, so it is held rather than removed.
    const parent = await homes.fixtureEntries(b, [{ path: at("parent") }, { path: at("parent", "inner") }])
    await rename(at("parent"), at("parent-moved"))
    await symlink(at("parent-moved"), at("parent"), windows ? "junction" : "dir")
    expect(await homes.removeFixtureEntries(parent).then(() => "removed", (error: Error) => error.message))
      .toContain("parent is no longer the plain folder")
    expect(await entry(at("parent-moved", "inner"))).toBeDefined()
    expect((await lstat(at("parent"))).isSymbolicLink()).toBe(true)
  })
})

test("close() removes open fixture entries, and holds a folder that now holds something or a link that names another folder", async () => {
  await using(async ({ homes, b }) => {
    const at = (...parts: string[]) => path.join(b.roots.home, ...parts)
    await homes.fixtureEntries(b, [{ path: at("moved-link"), link: b.roots.state }])
    await homes.fixtureEntries(b, [{ path: at("kept") }])
    await homes.fixtureEntries(b, [{ path: at("gone") }])
    await writeFile(at("kept", "Fixture-note"), "something")
    await (windows ? rmdir(at("moved-link")) : unlink(at("moved-link")))
    await symlink(b.roots.data, at("moved-link"), windows ? "junction" : "dir")
    const unresolved = (await homes.close()).map((item) => item.reason)
    // The untouched entry went; the folder now holding a file and the link now naming another folder are held.
    expect(await entry(at("gone"))).toBeUndefined()
    expect(unresolved.filter((reason) => reason.includes("Fixture entries held")).length).toBe(2)
    expect(await readFile(at("kept", "Fixture-note"), "utf8")).toBe("something")
    expect(await realpath(at("moved-link"))).toBe(await realpath(b.roots.data))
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

/** One open rename of A's whole home or of its data folder, with what its undo touches. */
async function renamedFor(homes: Homes, a: Home, kind: "home" | "data") {
  if (kind === "home") {
    const renamed = await homes.renameHome(a, "FixtureMoved")
    return { config: renamed.serviceConfig, moved: renamed.roots.home, first: a.roots.home, restore: () => homes.renameHome(renamed, "FixtureA") }
  }
  const renamed = await homes.renameRoot(a, "data")
  const first = path.join(a.roots.home, "data")
  return { config: renamed.serviceConfig, moved: `${first}-renamed`, first, restore: () => homes.restoreRoot(renamed) }
}

for (const kind of ["home", "data"] as const)
  test(`a ${kind} rename's undo re-proves its saved config's object before any move or write; a same-byte confusable is held with no effect`, async () => {
    await using(async ({ parent, homes, a }) => {
      const original = await readFile(a.serviceConfig, "utf8")
      const undo = await renamedFor(homes, a, kind)
      const written = await readFile(undo.config, "utf8")
      expect(written).not.toBe(original)
      const aside = `${undo.config}.aside`
      const outside = path.join(parent, "Fixture-elsewhere")
      await mkdir(outside)
      const sentinel = path.join(outside, path.basename(undo.config))
      /** Held: the undo refused, the folder is still at its new name, and neither the owned file nor the sentinel changed. */
      const held = async (owned: string) => {
        expect(await undo.restore().then(() => "restored", (error: Error) => error.message)).not.toBe("restored")
        expect([await entry(undo.moved) !== undefined, await entry(undo.first) !== undefined]).toEqual([true, false])
        expect([await readFile(owned, "utf8"), await readFile(sentinel, "utf8")]).toEqual([written, written])
      }
      // A same-byte file outside the home given the config's name as its second name (the review's case).
      await rename(undo.config, aside)
      await writeFile(sentinel, written)
      await link(sentinel, undo.config)
      await held(aside)
      await unlink(undo.config)
      // A distinct plain one-link file with the same bytes at the config's name: only the object identity tells it apart.
      await writeFile(undo.config, written)
      await held(aside)
      await unlink(undo.config)
      await rename(aside, undo.config)
      // The owned config itself, given a second name outside the home: the right object, but no longer one link.
      const second = path.join(parent, "Fixture-second-name.json")
      await link(undo.config, second)
      expect(await undo.restore().then(() => "restored", (error: Error) => error.message)).toContain("one link")
      expect([await entry(undo.moved) !== undefined, await readFile(second, "utf8")]).toEqual([true, written])
      await unlink(second)
      // The config's folder replaced by a link to an outside folder holding a same-byte file of the config's name.
      const folder = path.dirname(undo.config)
      await rename(folder, `${folder}-aside`)
      await symlink(outside, folder, windows ? "junction" : "dir")
      expect(await undo.restore().then(() => "restored", (error: Error) => error.message)).toContain("Linked path")
      expect([await entry(undo.moved) !== undefined, await readFile(sentinel, "utf8")]).toEqual([true, written])
      await (windows ? rmdir(folder) : unlink(folder))
      await rename(`${folder}-aside`, folder)
      // The valid case: the owned, unchanged one-link file. Restored, and the sentinel never written.
      expect(await undo.restore()).toBe(a)
      expect([await readFile(a.serviceConfig, "utf8"), await entry(undo.moved), await readFile(sentinel, "utf8")])
        .toEqual([original, undefined, written])
    })
  })

for (const kind of ["home", "data"] as const)
  test(`a ${kind} rename's undo interrupted after the move back: a retry restores only the config, through its object`, async () => {
    await using(async ({ homes, a, journal }) => {
      const original = await readFile(a.serviceConfig, "utf8")
      const undo = await renamedFor(homes, a, kind)
      const written = await readFile(undo.config, "utf8")
      // The folder moved back, as the undo does first; the write that follows it never happened.
      await rename(undo.moved, undo.first)
      expect(await readFile(a.serviceConfig, "utf8")).toBe(written)
      expect(await undo.restore()).toBe(a)
      expect(await readFile(a.serviceConfig, "utf8")).toBe(original)
      expect((await journal()).at(-1)?.phase).toBe("undone")
    })
  })

test("a folder rename's undo re-proves the home it was made in: the moved folder inside another folder at that name is held", async () => {
  await using(async ({ homes, a }) => {
    const renamed = await homes.renameRoot(a, "state")
    const home = a.roots.home
    const aside = `${home}-aside`
    // A's home moved aside and a new folder made at its name, holding the very renamed folder object.
    await rename(home, aside)
    await mkdir(home)
    await rename(path.join(aside, "state-renamed"), path.join(home, "state-renamed"))
    expect(await homes.restoreRoot(renamed).then(() => "restored", (error: Error) => error.message)).toContain("no longer the folder")
    expect([await entry(path.join(home, "state-renamed")) !== undefined, await entry(path.join(home, "state"))]).toEqual([true, undefined])
    // As it was: the undo goes through.
    await rename(path.join(home, "state-renamed"), path.join(aside, "state-renamed"))
    await rmdir(home)
    await rename(aside, home)
    expect(await homes.restoreRoot(renamed)).toBe(a)
    expect(await entry(path.join(home, "state-renamed"))).toBeUndefined()
  })
})

test("a data or state folder rename: the same object at <base>-renamed, the start's view moved with it, and exactly undone", async () => {
  await using(async ({ homes, a, journal }) => {
    const original = await readFile(a.serviceConfig, "utf8")
    for (const base of ["data", "state"] as const) {
      const folder = path.join(a.roots.home, base)
      const { ino } = await lstat(folder, { bigint: true })
      const renamed = await homes.renameRoot(a, base)
      expect((await lstat(`${folder}-renamed`, { bigint: true })).ino).toBe(ino)
      expect(await entry(folder)).toBeUndefined()
      expect(renamed.roots[base]).toBe(path.join(`${folder}-renamed`, "opencode"))
      expect(renamed.env[base === "data" ? "XDG_DATA_HOME" : "XDG_STATE_HOME"]).toBe(`${folder}-renamed`)
      if (base === "data") {
        expect(renamed.roots.database).toBe(path.join(`${folder}-renamed`, "opencode", "Fixture.db"))
        expect(JSON.parse(await readFile(renamed.serviceConfig, "utf8")).env.OPENCODE_DB).toBe(renamed.roots.database)
      } else {
        expect(renamed.reference).toBe(path.join(`${folder}-renamed`, "opencode", "interlink-peer.json"))
        expect(await readFile(renamed.serviceConfig, "utf8")).toBe(original)
      }
      // One open folder rename per home: the other folder waits for the restore.
      await expect(homes.renameRoot(renamed, base === "data" ? "state" : "data")).rejects.toThrow("no alias or open rename")
      expect(await homes.restoreRoot(renamed)).toBe(a)
      expect((await lstat(folder, { bigint: true })).ino).toBe(ino)
      expect(await entry(`${folder}-renamed`)).toBeUndefined()
      expect(await readFile(a.serviceConfig, "utf8")).toBe(original)
    }
    expect((await journal()).map((line) => `${line.kind}:${line.phase}`)).toEqual([
      "root-rename:planned", "root-rename:made", "root-rename:undone", "root-rename:planned", "root-rename:made", "root-rename:undone",
    ])
    // A taken new name is refused before any effect.
    await mkdir(path.join(a.roots.home, "data-renamed"))
    await expect(homes.renameRoot(a, "data")).rejects.toThrow("not free")
    expect((await journal()).length).toBe(6)
  })
})

test("close() moves an open folder rename back, and holds one whose names now hold another object or a changed config", async () => {
  await using(async ({ homes, a, b }) => {
    await homes.renameRoot(a, "data")
    const held = await homes.renameRoot(b, "state")
    // B's renamed name replaced by a distinct folder (the renamed one moved aside): held, nothing moved over it.
    await rename(path.join(b.roots.home, "state-renamed"), path.join(b.roots.home, "state-aside"))
    await mkdir(path.join(b.roots.home, "state-renamed"))
    const unresolved = (await homes.close()).map((item) => item.reason)
    expect(await entry(path.join(a.roots.home, "data-renamed"))).toBeUndefined()
    expect(await entry(a.roots.data)).toBeDefined()
    expect(unresolved.length).toBe(1)
    expect(await entry(path.join(b.roots.home, "state-aside"))).toBeDefined()
    expect(await entry(b.roots.state)).toBeUndefined()
    expect(held.roots.state).toBe(path.join(b.roots.home, "state-renamed", "opencode"))
  })
  await using(async ({ homes, a }) => {
    const renamed = await homes.renameRoot(a, "data")
    await writeFile(renamed.serviceConfig, "{}\n")
    const unresolved = (await homes.close()).map((item) => item.reason)
    expect(unresolved.length).toBe(1)
    expect(unresolved[0]).toContain("not what the folder rename wrote")
    expect(await entry(path.join(a.roots.home, "data-renamed"))).toBeDefined()
  })
})

test("a copy nested inside its source: made in the source's own folder on the b port, never copying itself; elsewhere refused", async () => {
  const parent = await canonical(await mkdtemp(path.join(os.tmpdir(), "cp115-nested-")), "folder")
  try {
    const root = path.join(parent, "FixtureRun")
    await mkdir(path.join(root, "private"), { recursive: true })
    const run = {
      root, build: path.join(parent, "FixtureBuild"), bun: process.execPath, privateDir: path.join(root, "private"),
      vault: path.join(root, "Vault"), channel: "local", id: "FixtureRunID", path: [path.dirname(process.execPath)],
      systemRoot: windows ? process.env.SystemRoot : undefined, ports: { a: 17231, b: 17232, model: 17233 },
    } as unknown as Run
    const origin = "http://127.0.0.1:17233"
    const homes = new Homes(run)
    const a = await homes.create("FixtureA", 17231, modelConfig(origin, "a", "FixtureKey", true))
    await writeFile(a.roots.database, "FixtureDatabase")
    const rewrite = () => modelConfig(origin, "b", "FixtureKey", true)
    // No copy port in this run, and no other home: beside is refused, nested on b is made.
    await expect(homes.copy(a, "FixtureBeside", rewrite)).rejects.toThrow("copy port")
    const other = await homes.create("FixtureB", 17232, {})
    await expect(homes.copy(a, "FixtureNested", rewrite, [], { within: other, port: "b" })).rejects.toThrow("own real source")
    await expect(homes.copy(a, "FixtureNested", rewrite, [], { within: a, port: "b" })).rejects.toThrow("copy port")
    const bare = new Homes(run)
    const source = await bare.create("FixtureC", 17231, modelConfig(origin, "a", "FixtureKey", true))
    await writeFile(source.roots.database, "FixtureDatabase")
    const { home: nested, record } = await bare.copy(source, "FixtureNested", rewrite, [], { within: source, port: "b" })
    expect(nested.roots.home).toBe(path.join(source.roots.home, "FixtureNested"))
    expect(nested.port).toBe(17232)
    expect(await readFile(nested.roots.database, "utf8")).toBe("FixtureDatabase")
    expect(await entry(path.join(nested.roots.home, "FixtureNested"))).toBeUndefined()
    expect(record.files.some((file) => file.path.startsWith("FixtureNested"))).toBe(false)
    expect(JSON.parse(await readFile(nested.serviceConfig, "utf8")).env.OPENCODE_DB).toBe(nested.roots.database)
    // A home-lease child's target: the source itself, or a sibling, from this controller; never the nested copy (not
    // beside its anchor), from it, or a home another controller made.
    expect(bare.leaseTarget(source, source)).toBe("FixtureC")
    expect(homes.leaseTarget(a, other)).toBe("FixtureB")
    expect(() => bare.leaseTarget(source, nested)).toThrow("beside its anchor")
    expect(() => bare.leaseTarget(nested, source)).toThrow("beside its anchor")
    expect(() => homes.leaseTarget(a, source)).toThrow("beside its anchor")
    // The nested copy beside itself: a real home of this controller with itself as its sibling, the old parent rule's
    // pass, but not one of the run's top-level homes; refused, where the source beside itself (valid but different) is
    // named above.
    expect(() => bare.leaseTarget(nested, nested)).toThrow("at the run's top level")
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("a home-lease child's target is bound to a real home of this controller: an alias or a copied Home value is refused", async () => {
  await using(async ({ homes, a, b }) => {
    expect(homes.leaseTarget(a, b)).toBe("FixtureB")
    expect(homes.leaseTarget(b, b)).toBe("FixtureB")
    const alias = await homes.aliasHome(b, "FixtureAlias")
    expect(() => homes.leaseTarget(a, alias)).toThrow("beside its anchor")
    expect(() => homes.leaseTarget(alias, a)).toThrow("beside its anchor")
    expect(() => homes.leaseTarget(a, { ...b })).toThrow("beside its anchor")
    await homes.unaliasHome(alias)
  })
})

test("the launcher-shape profile: made once, then re-proved on every use; a linked or replaced folder, or one already there, is refused", async () => {
  await using(async ({ parent, run, homes }) => {
    const profile = await homes.launcherProfile()
    expect(profile).toBe(path.join(run.root, "Profile"))
    expect(await homes.launcherProfile()).toBe(profile)
    const roaming = path.join(profile, "AppData", "Roaming")
    // Roaming moved aside and a link to an outside folder put in its place: refused, and nothing is moved back.
    const outside = path.join(parent, "Fixture-outside")
    await mkdir(outside)
    await rename(roaming, `${roaming}-aside`)
    await symlink(outside, roaming, windows ? "junction" : "dir")
    await expect(homes.launcherProfile()).rejects.toThrow()
    await (windows ? rmdir(roaming) : unlink(roaming))
    // A distinct plain folder at that name: canonical, but not the folder made, so refused too.
    await mkdir(roaming)
    await expect(homes.launcherProfile()).rejects.toThrow("no longer its own plain folder")
    await rmdir(roaming)
    await rename(`${roaming}-aside`, roaming)
    expect(await homes.launcherProfile()).toBe(profile)
    // Another controller of the same run finds the profile already there: not its own, refused.
    await expect(new Homes(run).launcherProfile()).rejects.toThrow("already exists")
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
