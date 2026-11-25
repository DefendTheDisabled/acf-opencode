// CP-ocp-115: the ordinary custody smoke's account-folder vault and its validation before any run root exists.
import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { accountFixtureVault, parseInput, sameStoredName } from "./manifest"

const windows = process.platform === "win32"

async function scratch() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "cp115-ordinary-vault-")))
  return { base, [Symbol.asyncDispose]: () => rm(base, { recursive: true, force: true }) }
}

async function fixtures(base: string, top = "ACF", middle = "interlink", leaf = "vault-fixtures") {
  const folder = path.join(base, top, middle, leaf)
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
    const folder = `${root}\\ACF\\interlink\\vault-fixtures`
    expect(parseInput({ ...input, vaultParent: folder }).vaultParent).toBe(folder)
    expect(() => parseInput({ ...input, vaultParent: "ACF\\interlink\\vault-fixtures" })).toThrow()
  })

  test("names compare as the file system compares them: ASCII case ignored on Windows only", () => {
    // Valid but different: another ASCII case of each name, on Windows.
    for (const [stored, name] of [["ACF", "ACF"], ["acf", "ACF"], ["Interlink", "interlink"], ["INTERLINK", "interlink"],
      ["Vault-Fixtures", "vault-fixtures"]] as const) {
      expect(sameStoredName(stored, name, true)).toBe(true)
      expect(sameStoredName(stored, name, false)).toBe(stored === name)
    }
    // Different names, on both: one letter more or less, the real vault, and non-ASCII lookalikes that lower-case
    // to the ASCII name (a Kelvin sign) or upper-case to it (a dotless i).
    for (const [stored, name] of [["interlinks", "interlink"], ["vault-fixture", "vault-fixtures"], ["vault", "vault-fixtures"],
      ["acf-interlink", "interlink"], ["interlin\u212a", "interlink"], ["\u0131nterlink", "interlink"], ["ACF ", "ACF"]] as const) {
      expect(sameStoredName(stored, name, true)).toBe(false)
      expect(sameStoredName(stored, name, false)).toBe(false)
    }
  })

  test("the vault is cp115-<run> in an existing ACF\\interlink\\vault-fixtures folder, apart and not yet present", async () => {
    await using s = await scratch()
    const folder = await fixtures(s.base)
    const run = path.join(s.base, "Run")
    await mkdir(run)
    expect(await accountFixtureVault(folder, "win-smoke-ordinary-01", [run], [])).toEqual({
      parent: folder, vault: path.join(folder, "cp115-win-smoke-ordinary-01"),
    })
    // Confusable folders, each another name: the leaf one letter short, the account's real vault, the middle one letter
    // long, the top or middle another word, the retired acf-interlink\fixtures layout, non-ASCII lookalikes.
    for (const other of [
      await fixtures(s.base, "ACF", "interlink", "vault-fixture"), await fixtures(s.base, "ACF", "interlink", "vault"),
      await fixtures(s.base, "ACF", "interlinks"), await fixtures(s.base, "other"), await fixtures(s.base, "ACF", "other"),
      await fixtures(s.base, "old", "acf-interlink", "fixtures"),
    ])
      await expect(accountFixtureVault(other, "win-smoke-ordinary-01", [run], [])).rejects.toThrow("ACF\\interlink\\vault-fixtures only")
    // Non-ASCII lookalikes, each alone in its own folder so no file system can fold it onto an existing name.
    for (const middle of ["interlin\u212a", "\u0131nterlink"]) {
      await using t = await scratch()
      const lookalike = await fixtures(t.base, "ACF", middle)
      await expect(accountFixtureVault(await realpath(lookalike), "r", [], [])).rejects.toThrow("ACF\\interlink\\vault-fixtures only")
    }
    await expect(accountFixtureVault(path.join(s.base, "absent", "ACF", "interlink", "vault-fixtures"), "r", [run], [])).rejects.toThrow()
    // Not apart from the run parent, or inside an excluded root.
    await expect(accountFixtureVault(folder, "r", [path.join(s.base, "ACF")], [])).rejects.toThrow("apart")
    await expect(accountFixtureVault(folder, "r", [run], [s.base])).rejects.toThrow("overlap excluded roots")
    // The run's own vault already present.
    await mkdir(path.join(folder, "cp115-r"))
    await expect(accountFixtureVault(folder, "r", [run], [])).rejects.toThrow("already exists")
  })

  test("another stored case of ACF or interlink is the same folder on Windows and another folder elsewhere", async () => {
    for (const [top, middle, leaf] of [["ACF", "Interlink", "vault-fixtures"], ["ACF", "INTERLINK", "vault-fixtures"],
      ["acf", "interlink", "vault-fixtures"], ["Acf", "Interlink", "Vault-Fixtures"]] as const) {
      await using s = await scratch()
      const folder = await fixtures(s.base, top, middle, leaf)
      if (windows) expect((await accountFixtureVault(folder, "r", [], [])).parent).toBe(folder)
      else await expect(accountFixtureVault(folder, "r", [], [])).rejects.toThrow("ACF\\interlink\\vault-fixtures only")
    }
  })

  test.skipIf(!windows)("only the stored spelling: the folder named in another case is refused", async () => {
    await using s = await scratch()
    const folder = await fixtures(s.base, "ACF", "Interlink")
    expect((await accountFixtureVault(folder, "r", [], [])).parent).toBe(folder)
    for (const other of [path.join(s.base, "ACF", "interlink", "vault-fixtures"), path.join(s.base, "acf", "Interlink", "vault-fixtures"),
      path.join(s.base, "ACF", "Interlink", "Vault-Fixtures")])
      await expect(accountFixtureVault(other, "r", [], [])).rejects.toThrow("stored spelling")
  })

  test("a linked vault-fixtures or interlink folder is refused, not followed", async () => {
    await using s = await scratch()
    const kind = windows ? "junction" : "dir"
    const real = await fixtures(s.base, "real", "interlink", "vault-fixtures")
    await mkdir(path.join(s.base, "ACF", "interlink"), { recursive: true })
    await symlink(real, path.join(s.base, "ACF", "interlink", "vault-fixtures"), kind)
    await expect(accountFixtureVault(path.join(s.base, "ACF", "interlink", "vault-fixtures"), "r", [], [])).rejects.toThrow()
    await mkdir(path.join(s.base, "linked", "ACF"), { recursive: true })
    await symlink(path.dirname(real), path.join(s.base, "linked", "ACF", "interlink"), kind)
    await expect(accountFixtureVault(path.join(s.base, "linked", "ACF", "interlink", "vault-fixtures"), "r", [], [])).rejects.toThrow()
  })
})
