// CP-ocp-115: the ordinary custody smoke's account-folder vault and its validation before any run root exists.
import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { accountFixtureVault, parseInput } from "./manifest"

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

  test.skipIf(!windows)("only the stored spelling: another case of the same folder is refused", async () => {
    await using s = await scratch()
    const folder = await fixtures(s.base)
    expect((await accountFixtureVault(folder, "r", [], [])).parent).toBe(folder)
    for (const other of [path.join(s.base, "ACF-INTERLINK", "fixtures"), path.join(s.base, "acf-interlink", "Fixtures")])
      await expect(accountFixtureVault(other, "r", [], [])).rejects.toThrow("stored spelling")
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
