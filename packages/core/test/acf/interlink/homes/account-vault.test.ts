// CP-ocp-115: the ordinary custody smoke's own release of its account-folder fixture vault, on synthetic trees only.
import { describe, expect, test } from "bun:test"
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { applyAccountVaultRelease, passedAsScored, planAccountVaultRelease, releaseAccountVault, type ScoredRow } from "./account-vault"
import { entry } from "./manifest"

const kind = process.platform === "win32" ? "junction" : "dir"
const run = "cp115-win-smoke-ordinary-01"
const layout = ["registry.json", "registry.lock", "keys/signer_A1.pk8", "keys/home_B2.pk8", "keys/home_C3.pk8", "leases/l1.lock",
  "leases/l1.json", "leases/l2.lock", "leases/l2.json"]

async function scratch() {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "cp115-account-vault-")))
  return { base, [Symbol.asyncDispose]: () => rm(base, { recursive: true, force: true }) }
}

/** `<base>\ACF\<middle>\vault-fixtures\<run>` in N's layout, plus an outside folder for link targets. */
async function tree(base: string, middle = "interlink", name = run) {
  const acf = path.join(base, "ACF"), interlink = path.join(acf, middle), parent = path.join(interlink, "vault-fixtures")
  const vault = path.join(parent, name), outside = path.join(base, "outside")
  await mkdir(path.join(vault, "keys"), { recursive: true })
  await mkdir(path.join(vault, "leases"))
  await mkdir(outside)
  await writeFile(path.join(outside, "kept.pk8"), "kept")
  for (const file of layout) await writeFile(path.join(vault, file), "fixture")
  return { acf, interlink, parent, vault, outside }
}

const files = async (folder: string): Promise<number> =>
  (await readdir(folder, { withFileTypes: true, recursive: true })).filter((item) => item.isFile()).length

describe("account-folder vault release", () => {
  test("removes exactly N's layout, leaves vault-fixtures empty and every sibling in ACF\\interlink as it was", async () => {
    await using s = await scratch()
    const t = await tree(s.base)
    // The shared folders: the account's real vault, the instance client's control folder, a file, a link, a file in ACF.
    await mkdir(path.join(t.interlink, "vault", "keys"), { recursive: true })
    await writeFile(path.join(t.interlink, "vault", "keys", "real.pk8"), "real")
    await mkdir(path.join(t.interlink, "v2", "control"), { recursive: true })
    await writeFile(path.join(t.interlink, "v2", "control", "c.json"), "{}")
    await writeFile(path.join(t.interlink, "note.txt"), "other")
    await symlink(t.outside, path.join(t.interlink, "elsewhere"), kind)
    await writeFile(path.join(t.acf, "worktree-cleanup.json"), "{}")
    const release = await releaseAccountVault(t.parent, t.vault)
    expect(release).toMatchObject({ outcome: "removed", problems: [], vaultPresent: true, fixturesLeft: 0 })
    expect(release.planned).toHaveLength(12)
    expect(release.removed).toEqual(release.planned)
    expect(release.planned.at(-1)).toBe(run)
    expect(await entry(t.vault)).toBeUndefined()
    expect(await readdir(t.parent)).toEqual([])
    expect(await readFile(path.join(t.interlink, "vault", "keys", "real.pk8"), "utf8")).toBe("real")
    expect(await files(path.join(t.interlink, "v2"))).toBe(1)
    expect(await entry(path.join(t.interlink, "note.txt"))).toBeDefined()
    expect(await entry(path.join(t.acf, "worktree-cleanup.json"))).toBeDefined()
    expect(await readFile(path.join(t.outside, "kept.pk8"), "utf8")).toBe("kept")
  })

  test("another stored case of interlink releases the same way", async () => {
    await using s = await scratch()
    const t = await tree(s.base, "Interlink")
    expect(await releaseAccountVault(t.parent, t.vault)).toMatchObject({ outcome: "removed", fixturesLeft: 0 })
  })

  test("refuses, before any effect, a link inside the vault, a linked keys folder, a second name and any other entry", async () => {
    const cases: [string, (t: Awaited<ReturnType<typeof tree>>) => Promise<void>, string][] = [
      ["link in keys", (t) => symlink(t.outside, path.join(t.vault, "keys", "zz-link.pk8"), kind), "link or reparse point: keys"],
      ["link at the top", (t) => symlink(t.outside, path.join(t.vault, "zz-link"), kind), "link or reparse point: zz-link"],
      ["linked keys folder", async (t) => {
        await rename(path.join(t.vault, "keys"), path.join(t.outside, "moved-keys"))
        await symlink(t.outside, path.join(t.vault, "keys"), kind)
      }, "link or reparse point: keys"],
      ["second name", async (t) => {
        await unlink(path.join(t.vault, "leases", "l2.lock"))
        await link(path.join(t.outside, "kept.pk8"), path.join(t.vault, "leases", "l2.lock"))
      }, "second name: leases"],
      ["stage leftover", (t) => writeFile(path.join(t.vault, "registry.json.stage-1"), "x"), "unexpected vault entry"],
      ["folder in keys", (t) => mkdir(path.join(t.vault, "keys", "x.pk8")), "unexpected entry keys"],
    ]
    for (const [name, change, problem] of cases) {
      await using s = await scratch()
      const t = await tree(s.base)
      await change(t)
      const before = await files(t.parent)
      const release = await releaseAccountVault(t.parent, t.vault)
      expect(release, name).toMatchObject({ outcome: "kept", reason: "preflight", removed: [] })
      expect(release.problems.join("|"), name).toContain(problem)
      expect(await files(t.parent), name).toBe(before)
      expect(await readFile(path.join(t.outside, "kept.pk8"), "utf8"), name).toBe("kept")
    }
  })

  test("another run's kept vault beside this one: this run's vault is released and the other is not read or touched", async () => {
    await using s = await scratch()
    const t = await tree(s.base)
    const other = path.join(t.parent, "cp115-lease-holder-kept")
    await mkdir(path.join(other, "keys"), { recursive: true })
    await writeFile(path.join(other, "keys", "home_K1.pk8"), "kept")
    await writeFile(path.join(other, "registry.json"), "kept")
    const release = await releaseAccountVault(t.parent, t.vault)
    expect(release).toMatchObject({ outcome: "removed", problems: [], vaultPresent: true, fixturesLeft: 1, othersLeft: ["cp115-lease-holder-kept"] })
    expect(release.planned.every((item) => item === run || item.startsWith(`${run}${path.sep}`))).toBe(true)
    expect(await entry(t.vault)).toBeUndefined()
    expect(await readFile(path.join(other, "keys", "home_K1.pk8"), "utf8")).toBe("kept")
    expect(await files(other)).toBe(2)
  })

  test("refuses when this run's vault is not there (another's is), this vault as a link, an empty vault and another vault name", async () => {
    {
      await using s = await scratch()
      const t = await tree(s.base)
      await rm(t.vault, { recursive: true })
      await mkdir(path.join(t.parent, "cp115-lease-holder-kept", "keys"), { recursive: true })
      await writeFile(path.join(t.parent, "cp115-lease-holder-kept", "keys", "home_K1.pk8"), "kept")
      expect(await releaseAccountVault(t.parent, t.vault)).toMatchObject({ outcome: "kept", vaultPresent: false, removed: [],
        problems: ["vault-fixtures does not hold this run's vault"] })
      expect(await files(path.join(t.parent, "cp115-lease-holder-kept"))).toBe(1)
    }
    {
      await using s = await scratch()
      const real = await tree(path.join(s.base, "real"))
      const parent = path.join(s.base, "ACF", "interlink", "vault-fixtures")
      await mkdir(parent, { recursive: true })
      await symlink(real.vault, path.join(parent, run), kind)
      expect(await releaseAccountVault(parent, path.join(parent, run))).toMatchObject({ outcome: "kept", problems: ["vault not a plain folder"] })
      expect(await files(real.vault)).toBe(9)
    }
    {
      await using s = await scratch()
      const parent = path.join(s.base, "ACF", "interlink", "vault-fixtures")
      await mkdir(path.join(parent, run), { recursive: true })
      const release = await releaseAccountVault(parent, path.join(parent, run))
      expect(release.outcome).toBe("kept")
      expect(release.problems.join("|")).toContain("N layout incomplete")
      expect(await entry(path.join(parent, run))).toBeDefined()
    }
    {
      await using s = await scratch()
      const t = await tree(s.base)
      const other = path.join(t.parent, "cp115-win-h-smoke-01")
      expect(await releaseAccountVault(t.parent, other)).toMatchObject({ outcome: "kept", problems: ["not this run's vault name"] })
    }
  })

  test("the L-75 lease holder's vault name releases; a confusable spelling of it does not", async () => {
    {
      await using s = await scratch()
      const t = await tree(s.base, "interlink", "cp115-lease-holder-l75-01")
      const release = await releaseAccountVault(t.parent, t.vault)
      expect(release).toMatchObject({ outcome: "removed", problems: [], fixturesLeft: 0 })
      expect(release.planned.at(-1)).toBe("cp115-lease-holder-l75-01")
    }
    for (const name of ["cp115-lease-holder-", "cp115-lease-holder-L75", "cp115-lease-holder-a_b", "cp115-lease-holderx-a"]) {
      await using s = await scratch()
      const t = await tree(s.base, "interlink", name)
      expect(await releaseAccountVault(t.parent, t.vault)).toMatchObject({ outcome: "kept", problems: ["not this run's vault name"] })
      expect(await files(t.vault)).toBe(9)
    }
  })

  test("a linked ACF, interlink or vault-fixtures stops the preflight before anything is read through it", async () => {
    for (const [level, problem] of [["acf", "ACF not a plain folder"], ["interlink", "interlink not a plain folder"],
      ["parent", "vault-fixtures not a plain folder"]] as const) {
      await using s = await scratch()
      const t = await tree(s.base)
      const real = path.join(s.base, `real-${level}`)
      await rename(t[level], real)
      await writeFile(path.join(real, "stray.json"), "{}")
      await symlink(real, t[level], kind)
      const release = await releaseAccountVault(t.parent, t.vault)
      expect(release).toMatchObject({ outcome: "kept", problems: [problem], planned: [], removed: [] })
      expect(release.vaultPresent).toBeUndefined()
      expect(await files(real)).toBe(10)
    }
  })

  test("the gate: only a stable, fully resolved report with every scheduled row passed, but the two expected not-run rows", () => {
    const scheduled = ["P", "W", "S", "C", "R"]
    const row = (id: string, result = "passed", observation = "ok"): ScoredRow => ({ id, result, observation })
    const good = [row("P"), row("W", "not-run", "MISSING: elevated"), row("S"), row("C", "not-run", "NOT RUN: separate"), row("R")]
    const report = (result: ScoredRow[], stable = true, unresolved = 0) => ({ stable, teardown: { unresolved }, result })
    expect(passedAsScored(report(good), scheduled, "W", "C")).toBe(true)
    const misses: [string, ReturnType<typeof report>][] = [
      ["a row failed", report([...good.slice(0, 4), row("R", "failed")])],
      ["a row invalidated", report([...good.slice(0, 4), row("R", "invalidated")])],
      ["another row not run", report([row("P", "not-run", "MISSING: x"), ...good.slice(1)])],
      ["wrong-owner not run without MISSING", report([good[0]!, row("W", "not-run", "skipped"), ...good.slice(2)])],
      ["corpus not run without NOT RUN", report([...good.slice(0, 3), row("C", "not-run", "MISSING: x"), good[4]!])],
      ["unstable provenance", report(good, false)],
      ["unresolved teardown", report(good, true, 1)],
      ["a scheduled row missing", report(good.slice(0, 4))],
      ["a row twice", report([...good.slice(0, 4), good[0]!])],
      ["an extra row", report([...good, row("X")])],
    ]
    for (const [name, value] of misses) expect(passedAsScored(value, scheduled, "W", "C"), name).toBe(false)
  })

  test("an object changed after the preflight stops the release at it", async () => {
    await using s = await scratch()
    const t = await tree(s.base)
    const plan = await planAccountVaultRelease(t.parent, t.vault)
    expect(plan.problems).toEqual([])
    const changed = path.join(t.vault, layout[2]!)
    await unlink(changed)
    await writeFile(changed, "replaced")
    const release = await applyAccountVaultRelease(plan)
    expect(release.reason).toBe("stopped")
    expect(release.error).toContain("changed since the preflight")
    expect(await readFile(changed, "utf8")).toBe("replaced")
    expect(await entry(t.vault)).toBeDefined()
  })
})
