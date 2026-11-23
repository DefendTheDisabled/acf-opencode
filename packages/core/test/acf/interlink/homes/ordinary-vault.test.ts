// CP-ocp-115: the ordinary custody smoke's account-folder vault, its validation and its exact-path removal.
import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeFixtureVault } from "./control"
import { accountFixtureVault, parseInput, type Run } from "./manifest"

const windows = process.platform === "win32"

async function scratch() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "cp115-ordinary-vault-")))
  return { base, [Symbol.asyncDispose]: () => rm(base, { recursive: true, force: true }) }
}

async function fixtures(base: string, container = "acf-interlink", leaf = "fixtures") {
  const folder = path.join(base, container, leaf)
  await mkdir(folder, { recursive: true })
  return folder
}

describe("account-folder fixture vault", () => {
  test.skipIf(!windows)("parse keeps an absolute vault folder and refuses a relative one", () => {
    const root = "C:\\Fixture"
    const input = {
      parent: `${root}\\Scratch`, run: "Fixture-Test", owner: { session: "FixtureOwner", project: "FixtureProject" },
      build: `${root}\\Source`, channel: "Fixture", pin: "1".repeat(40), bun: `${root}\\Runtime\\bun`,
      bunSha256: "2".repeat(64), git: `${root}\\Runtime\\git`, excluded: [`${root}\\Excluded`],
      systemRoot: `${root}\\System`, path: [`${root}\\System\\bin`], ports: { a: 17120, b: 17121, model: 17122 },
    }
    expect(parseInput(input).vaultParent).toBeUndefined()
    expect(parseInput({ ...input, vaultParent: `${root}\\acf-interlink\\fixtures` }).vaultParent).toBe(`${root}\\acf-interlink\\fixtures`)
    expect(() => parseInput({ ...input, vaultParent: "acf-interlink\\fixtures" })).toThrow()
  })

  test("the vault is cp115-<run> in an existing acf-interlink\\fixtures folder, apart and not yet present", async () => {
    await using s = await scratch()
    const folder = await fixtures(s.base)
    const run = path.join(s.base, "Run")
    await mkdir(run)
    expect(await accountFixtureVault(folder, "win-smoke-ordinary-01", [run], [])).toEqual({
      parent: folder, vault: path.join(folder, "cp115-win-smoke-ordinary-01"),
    })
    // Confusable folders: one name wrong, the container's name wrong, missing.
    for (const other of [await fixtures(s.base, "acf-interlink", "fixture"), await fixtures(s.base, "acf-interlinks", "fixtures"),
      await fixtures(s.base, "other", "fixtures")])
      await expect(accountFixtureVault(other, "win-smoke-ordinary-01", [run], [])).rejects.toThrow("acf-interlink\\fixtures only")
    await expect(accountFixtureVault(path.join(s.base, "absent", "acf-interlink", "fixtures"), "r", [run], [])).rejects.toThrow()
    // Not apart from the run parent, or inside an excluded root.
    await expect(accountFixtureVault(folder, "r", [path.join(s.base, "acf-interlink")], [])).rejects.toThrow("apart")
    await expect(accountFixtureVault(folder, "r", [run], [s.base])).rejects.toThrow("overlap excluded roots")
    // The run's own vault already present.
    await mkdir(path.join(folder, "cp115-r"))
    await expect(accountFixtureVault(folder, "r", [run], [])).rejects.toThrow("already exists")
  })

  test("a linked fixtures folder is refused, not followed", async () => {
    await using s = await scratch()
    const real = await fixtures(s.base, "real", "fixtures")
    const container = path.join(s.base, "acf-interlink")
    await mkdir(container)
    await symlink(real, path.join(container, "fixtures"), windows ? "junction" : "dir")
    await expect(accountFixtureVault(path.join(container, "fixtures"), "r", [], [])).rejects.toThrow()
  })
})

const runFor = (vaultParent: string, run: string, vault = path.join(vaultParent, `cp115-${run}`)) =>
  ({ vault, vaultParent, run }) as unknown as Run

async function vaultAt(folder: string, run: string) {
  const vault = path.join(folder, `cp115-${run}`)
  await mkdir(path.join(vault, "keys"), { recursive: true })
  await mkdir(path.join(vault, "leases"))
  await writeFile(path.join(vault, "registry.json"), "{}")
  await writeFile(path.join(vault, "registry.lock"), "")
  await writeFile(path.join(vault, "keys", "fixture.pk8"), "fixture")
  await writeFile(path.join(vault, "leases", "fixture.lock"), "")
  return vault
}

describe("removing the run's own fixture vault", () => {
  test("removes every entry by exact path and reports the fixtures folder empty", async () => {
    await using s = await scratch()
    const folder = await fixtures(s.base)
    const vault = await vaultAt(folder, "r")
    const removal = await removeFixtureVault(runFor(folder, "r"))
    expect(removal).toEqual({
      removed: ["keys", path.join("keys", "fixture.pk8"), "leases", path.join("leases", "fixture.lock"), "registry.json", "registry.lock"],
      vaultGone: true, fixturesLeft: 0,
    })
    expect(existsSync(vault)).toBe(false)
    expect(existsSync(folder)).toBe(true)
  })

  test("another entry left in the fixtures folder is counted, not removed", async () => {
    await using s = await scratch()
    const folder = await fixtures(s.base)
    await vaultAt(folder, "r")
    await mkdir(path.join(folder, "cp115-other"))
    expect((await removeFixtureVault(runFor(folder, "r"))).fixturesLeft).toBe(1)
    expect(await readdir(folder)).toEqual(["cp115-other"])
  })

  test("a link inside the vault is refused and its target is untouched", async () => {
    await using s = await scratch()
    const folder = await fixtures(s.base)
    const vault = await vaultAt(folder, "r")
    const outside = path.join(s.base, "outside")
    await mkdir(outside)
    await writeFile(path.join(outside, "kept.txt"), "kept")
    await symlink(outside, path.join(vault, "aaa-link"), windows ? "junction" : "dir")
    await expect(removeFixtureVault(runFor(folder, "r"))).rejects.toThrow("A link inside the fixture vault")
    expect(await readFile(path.join(outside, "kept.txt"), "utf8")).toBe("kept")
    expect(existsSync(vault)).toBe(true)
  })

  test("a second name inside the vault is refused and the other name is untouched", async () => {
    await using s = await scratch()
    const folder = await fixtures(s.base)
    const vault = await vaultAt(folder, "r")
    const other = path.join(s.base, "other.bin")
    await writeFile(other, "other")
    await link(other, path.join(vault, "aaa-second"))
    await expect(removeFixtureVault(runFor(folder, "r"))).rejects.toThrow("second name")
    expect(await readFile(other, "utf8")).toBe("other")
  })

  test("only this run's own cp115-<run> child of the fixtures folder", async () => {
    await using s = await scratch()
    const folder = await fixtures(s.base)
    const vault = await vaultAt(folder, "r")
    for (const run of [runFor(folder, "other", vault), runFor(path.join(s.base, "acf-interlink"), "r", vault),
      { vault, run: "r" } as unknown as Run])
      await expect(removeFixtureVault(run)).rejects.toThrow("Not this run's own")
    expect(existsSync(path.join(vault, "registry.json"))).toBe(true)
  })
})
