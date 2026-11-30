// CP-ocp-115: the ordinary custody smoke's account-folder vault, set up by the controller before any run root exists.
import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { accountFixtureVault, type CustodyCheck, entry, parseInput, sameStoredName } from "./manifest"

const windows = process.platform === "win32"
const link = windows ? "junction" : "dir"

async function scratch() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "cp115-ordinary-vault-")))
  return { base, [Symbol.asyncDispose]: () => rm(base, { recursive: true, force: true }) }
}

/**
 * A stand-in for N's custody walk: records each target; like N, a target whose parent folder is missing cannot be
 * resolved (unsafe); otherwise answers from `answers` in order (default safe).
 */
function custodyStub(...answers: Awaited<ReturnType<CustodyCheck>>[]) {
  const targets: string[] = []
  const check: CustodyCheck = async (target) => {
    targets.push(target)
    if (!(await entry(path.dirname(target)))) return { type: "unsafe", path: target, problem: "the vault folder could not be resolved" }
    return answers.shift() ?? { type: "safe" }
  }
  return { check, targets }
}

const unsafe = { type: "unsafe", path: "X", problem: "other accounts can write to the ancestor" } as const
const declare = (base: string, ...names: string[]) => path.join(base, ...(names.length ? names : ["ACF", "interlink", "vault-fixtures"]))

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

  test("stored names compare as the file system compares them: ASCII case ignored on Windows only", () => {
    // Valid but different: another ASCII case of each name, on Windows.
    for (const [stored, name] of [["ACF", "ACF"], ["acf", "ACF"], ["Interlink", "interlink"], ["INTERLINK", "interlink"],
      ["Vault-Fixtures", "vault-fixtures"]] as const) {
      expect(sameStoredName(stored, name, true)).toBe(true)
      expect(sameStoredName(stored, name, false)).toBe(stored === name)
    }
    // Different names, on both: one letter more or less, the real vault, the retired name, and non-ASCII lookalikes
    // that lower-case to the ASCII name (a Kelvin sign) or upper-case to it (a dotless i).
    for (const [stored, name] of [["interlinks", "interlink"], ["vault-fixture", "vault-fixtures"], ["vault", "vault-fixtures"],
      ["acf-interlink", "interlink"], ["interlin\u212a", "interlink"], ["\u0131nterlink", "interlink"], ["ACF ", "ACF"]] as const) {
      expect(sameStoredName(stored, name, true)).toBe(false)
      expect(sameStoredName(stored, name, false)).toBe(false)
    }
  })

  test("creates interlink and vault-fixtures under an existing ACF, with N's walk safe before and after", async () => {
    await using s = await scratch()
    await mkdir(path.join(s.base, "ACF"))
    const run = path.join(s.base, "Run")
    await mkdir(run)
    const stub = custodyStub()
    const folder = declare(s.base)
    expect(await accountFixtureVault(folder, "win-smoke-ordinary-01", [run], [], stub.check)).toEqual({
      parent: folder, vault: path.join(folder, "cp115-win-smoke-ordinary-01"),
      setup: { created: ["interlink", "vault-fixtures"], custody: { before: "safe", after: "safe" } },
    })
    // N walks each missing level from its existing parent before it is created, then the vault path twice.
    expect(stub.targets).toEqual([path.dirname(folder), folder, path.join(folder, "cp115-win-smoke-ordinary-01"),
      path.join(folder, "cp115-win-smoke-ordinary-01")])
    // Existing folders are reused, nothing created; this run's own vault present is refused.
    const again = custodyStub()
    expect((await accountFixtureVault(folder, "r", [run], [], again.check)).setup.created).toEqual([])
    await mkdir(path.join(folder, "cp115-r"))
    await expect(accountFixtureVault(folder, "r", [run], [], custodyStub().check)).rejects.toThrow("already exists")
  })

  test("another stored case of interlink is the same folder on Windows; elsewhere the program makes its own", async () => {
    await using s = await scratch()
    await mkdir(path.join(s.base, "ACF", "Interlink", "vault-fixtures"), { recursive: true })
    const result = await accountFixtureVault(declare(s.base), "r", [], [], custodyStub().check)
    if (windows) {
      expect(result.parent).toBe(path.join(s.base, "ACF", "Interlink", "vault-fixtures"))
      expect(result.setup.created).toEqual([])
    } else {
      expect(result.parent).toBe(declare(s.base))
      expect(result.setup.created).toEqual(["interlink", "vault-fixtures"])
    }
  })

  test("refuses another declared name, a missing ACF, an unsafe chain, a link or file at any level, and overlap, creating nothing", async () => {
    await using s = await scratch()
    await mkdir(path.join(s.base, "ACF"))
    const nothingCreated = async () => expect(await entry(path.join(s.base, "ACF", "interlink"))).toBeUndefined()
    // The declaration names the three folders exactly; another word, another case, the real vault or the old layout fail.
    for (const names of [["acf", "interlink", "vault-fixtures"], ["ACF", "Interlink", "vault-fixtures"], ["ACF", "interlink", "vault-fixture"],
      ["ACF", "interlink", "vault"], ["ACF", "interlinks", "vault-fixtures"], ["acf-interlink", "fixtures"]]) {
      await expect(accountFixtureVault(declare(s.base, ...names), "r", [], [], custodyStub().check)).rejects.toThrow("vault-fixtures only")
    }
    await nothingCreated()
    // N's walk unsafe at the first missing level: nothing created. Overlap with the run parent or an excluded root:
    // refused first.
    await expect(accountFixtureVault(declare(s.base), "r", [], [], custodyStub(unsafe).check)).rejects.toThrow("unsafe")
    await expect(accountFixtureVault(declare(s.base), "r", [path.join(s.base, "ACF")], [], custodyStub().check)).rejects.toThrow("apart")
    await expect(accountFixtureVault(declare(s.base), "r", [], [s.base], custodyStub().check)).rejects.toThrow("overlap excluded roots")
    await nothingCreated()
    // A missing ACF is another program's folder to create, not this one's.
    await using t = await scratch()
    await expect(accountFixtureVault(declare(t.base), "r", [], [], custodyStub().check)).rejects.toThrow("ACF folder does not exist")
    expect(await entry(path.join(t.base, "ACF"))).toBeUndefined()
    // N's walk unsafe at the second level: interlink was created, vault-fixtures is not.
    await expect(accountFixtureVault(declare(s.base), "r", [], [], custodyStub({ type: "safe" }, unsafe).check)).rejects.toThrow("unsafe")
    expect(await entry(path.join(s.base, "ACF", "interlink"))).toBeDefined()
    expect(await entry(declare(s.base))).toBeUndefined()
    // With both folders present: unsafe for the vault path before, or in its stored spelling after, is refused.
    await mkdir(declare(s.base))
    await expect(accountFixtureVault(declare(s.base), "r", [], [], custodyStub(unsafe).check)).rejects.toThrow("unsafe")
    await expect(accountFixtureVault(declare(s.base), "r", [], [], custodyStub({ type: "safe" }, unsafe).check)).rejects.toThrow("unsafe")
  })

  test("a link or a file at ACF, interlink or vault-fixtures is refused, not followed", async () => {
    for (const level of [1, 2, 3]) {
      await using s = await scratch()
      const names = ["ACF", "interlink", "vault-fixtures"]
      const real = path.join(s.base, "real", ...names)
      await mkdir(real, { recursive: true })
      const at = path.join(s.base, ...names.slice(0, level))
      await mkdir(path.dirname(at), { recursive: true })
      await symlink(path.join(s.base, "real", ...names.slice(0, level)), at, link)
      await expect(accountFixtureVault(declare(s.base), "r", [], [], custodyStub().check)).rejects.toThrow(`${names[level - 1]} is not a plain folder`)
      expect(await entry(path.join(real, "cp115-r"))).toBeUndefined()
    }
    await using s = await scratch()
    await mkdir(path.join(s.base, "ACF", "interlink"), { recursive: true })
    await writeFile(path.join(s.base, "ACF", "interlink", "vault-fixtures"), "x")
    await expect(accountFixtureVault(declare(s.base), "r", [], [], custodyStub().check)).rejects.toThrow("vault-fixtures is not a plain folder")
  })
})
