// ACF: CP-ocp-114 (N-T-HELPER permission repair: actual FFI tightening and readback, refusals beside healthy controls).
import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync } from "node:fs"
import { chmod, chown, link, mkdir, readdir, readFile, rename, rm, rmdir, symlink, unlink } from "node:fs/promises"
import { tmpdir as tmpdirSync } from "node:os"
import { dirname, join } from "node:path"
import { tmpdir } from "../../../fixture/tmpdir.js"
import { InterlinkNetworkStore as Store } from "../../../../src/acf/interlink/network/store.js"
import { InterlinkNetworkIdentity } from "../../../../src/acf/interlink/network/identity.js"
import {
  damage,
  damages,
  icacls,
  isPrivate,
  leaseFile,
  observe,
  owner,
  users,
  USERS,
  widenDirectory,
  writeDataOpen,
} from "./acl.fixtures.js"
import { holder, storeFixture } from "./store.fixtures.js"

const windows = process.platform === "win32"
const root0 = process.platform === "linux" && process.geteuid?.() === 0
const backend = async () =>
  windows
    ? (await import("../../../../src/acf/interlink/network/store.win32.js")).InterlinkNetworkStoreWin32.make()
    : (await import("../../../../src/acf/interlink/network/store.posix.js")).InterlinkNetworkStorePosix.make()
const bytes = new Uint8Array([7, 1, 4])
/** Make an empty Windows folder case-sensitive (fsutil); a capability this token may lack, reported as a skip. */
async function sensitiveFolder(path: string) {
  await mkdir(path)
  const enabled = Bun.spawnSync(["fsutil.exe", "file", "setCaseSensitiveInfo", path, "enable"])
  if (enabled.exitCode !== 0) throw new Error(`Per-folder case sensitivity could not be enabled: ${enabled.stdout}`)
  return path
}
const caseSensitiveFolders =
  windows &&
  (() => {
    // A folder this probe itself created, removed only if it did, and never recursively.
    let probe: string | undefined
    try {
      probe = mkdtempSync(join(tmpdirSync(), "peer-case-capability-"))
      return Bun.spawnSync(["fsutil.exe", "file", "setCaseSensitiveInfo", probe, "enable"]).exitCode === 0
    } catch {
      return false
    } finally {
      if (probe !== undefined) rmdirSync(probe)
    }
  })()

/** A tail's held proof of these folders in turn: "proved", or the refusal's path and problem. Released either way. */
async function tailProof(start: string, folders: string[], options: { ancestors?: boolean } = {}) {
  const hold = await Store.holdTail(start, options)
  try {
    for (const folder of folders) hold.prove(folder)
    return "proved" as const
  } catch (error) {
    if (error instanceof Store.CustodyRefused) return { path: error.path, problem: error.problem }
    throw error
  } finally {
    hold.release()
  }
}

function refused(run: () => unknown): Store.RepairRefused {
  try {
    run()
  } catch (error) {
    if (error instanceof Store.RepairRefused) return error
    throw error
  }
  throw new Error("Expected a permission-repair refusal")
}

/** A private directory with its registry guard held, as the real vault holds it during repair. */
async function privateDirectory(prefix: string) {
  const root = await tmpdir(prefix)
  const io = await backend()
  const dir = join(root.path, "private")
  io.directory(dir, true)
  const release = io.lock(join(dir, "registry.lock"))
  if (!release) throw new Error("Unexpected busy")
  return {
    root,
    io,
    dir,
    async [Symbol.asyncDispose]() {
      release()
      io.close()
      await root[Symbol.asyncDispose]()
    },
  }
}

describe("file repair (actual FFI)", () => {
  test("tightens each widened private file and reads it back; a healthy file is left unchanged", async () => {
    await using f = await privateDirectory("peer-repair-file-")
    const file = join(f.dir, "fixture.bin")
    f.io.write(file, bytes, true)
    const healthy = await observe(file)
    expect(isPrivate(healthy)).toBe(true)
    expect(f.io.repairFile(file)).toBe(false)
    expect(await observe(file)).toEqual(healthy)
    for (const kind of damages) {
      await damage(file, kind)
      expect(isPrivate(await observe(file))).toBe(false)
      expect(() => f.io.read(file, 16)).toThrow()
      expect(f.io.repairFile(file)).toBe(true)
      expect(await observe(file)).toEqual(healthy)
      expect([...f.io.read(file, 16)]).toEqual([...bytes])
    }
  })

  test.skipIf(root0)(
    "a file its owner can no longer open is refused unchanged, for the owner's manual procedure",
    async () => {
      await using f = await privateDirectory("peer-repair-lost-")
      const file = join(f.dir, "fixture.bin")
      f.io.write(file, bytes, true)
      await damage(file, "owner-lost")
      const lost = await observe(file)
      expect(refused(() => f.io.repairFile(file)).message).toContain(
        windows ? "cannot hold the exact file" : "unavailable",
      )
      expect(await observe(file)).toEqual(lost)
      if (windows) icacls(file, "/grant", `*${owner()}:(F)`)
      else await chmod(file, 0o600)
      expect(f.io.repairFile(file)).toBe(windows)
      expect(isPrivate(await observe(file))).toBe(true)
    },
  )

  test("a hard-linked file is refused unchanged; the same file with one name is repaired", async () => {
    await using f = await privateDirectory("peer-repair-link-")
    const file = join(f.dir, "fixture.bin"),
      extra = join(f.dir, "extra.bin")
    f.io.write(file, bytes, true)
    await damage(file, "wide")
    await link(file, extra)
    const damaged = await observe(file)
    expect(refused(() => f.io.repairFile(file)).message).toContain("hard link")
    expect(await observe(file)).toEqual(damaged)
    await unlink(extra)
    expect(f.io.repairFile(file)).toBe(true)
    expect(isPrivate(await observe(file))).toBe(true)
  })

  test("a link or reparse point at the exact name is refused; a regular file there is repaired", async () => {
    await using f = await privateDirectory("peer-repair-alias-")
    const name = join(f.dir, "fixture.bin")
    const target = join(f.dir, "target.bin")
    f.io.write(target, bytes, true)
    await damage(target, "wide")
    if (windows) {
      // An unprivileged token cannot create a file symbolic link; a junction is a real reparse object at the name.
      const folder = join(f.root.path, "elsewhere")
      await mkdir(folder)
      await symlink(folder, name, "junction")
      expect(refused(() => f.io.repairFile(name)).message).toContain("reparse point")
      await rmdir(name)
    } else {
      await symlink(target, name)
      expect(refused(() => f.io.repairFile(name)).message).toContain("symbolic link")
      expect(isPrivate(await observe(target))).toBe(false)
      await unlink(name)
    }
    f.io.write(name, bytes, true)
    await damage(name, "wide")
    expect(f.io.repairFile(name)).toBe(true)
    expect(isPrivate(await observe(name))).toBe(true)
  })

  test.skipIf(!windows)(
    "Windows: the repair handle excludes any other delete of the exact file until readback",
    async () => {
      await using root = await tmpdir("peer-repair-held-")
      const dir = join(root.path, "private")
      const file = join(dir, "fixture.bin")
      // Share checks do not depend on the principal: this process's own delete stands in for an account the widened
      // file's DACL would let delete it.
      const attempts: string[] = []
      const { InterlinkNetworkStoreWin32 } = await import("../../../../src/acf/interlink/network/store.win32.js")
      const io = InterlinkNetworkStoreWin32.make({
        cut: (name) => {
          if (name !== "repair-held") return
          try {
            unlinkSync(file)
            attempts.push("deleted")
          } catch (error) {
            attempts.push((error as NodeJS.ErrnoException).code ?? "error")
          }
        },
      })
      try {
        io.directory(dir, true)
        io.write(file, bytes, true)
        await damage(file, "wide")
        expect(io.repairFile(file)).toBe(true)
        expect(attempts).toEqual(["EBUSY"])
        expect(existsSync(file)).toBe(true)
        expect(isPrivate(await observe(file))).toBe(true)
      } finally {
        io.close()
      }
    },
  )

  test.skipIf(!root0)(
    "root lane: a foreign-owned file is refused unchanged; the owner's file is repaired",
    async () => {
      await using f = await privateDirectory("peer-repair-owner-")
      const file = join(f.dir, "fixture.bin")
      f.io.write(file, bytes, true)
      await damage(file, "wide")
      await chown(file, 65534, 65534)
      const foreign = await observe(file)
      expect(refused(() => f.io.repairFile(file)).message).toContain("wrong owner")
      expect(await observe(file)).toEqual(foreign)
      await chown(file, 0, 0)
      expect(f.io.repairFile(file)).toBe(true)
      expect(isPrivate(await observe(file))).toBe(true)
    },
  )
})

describe("ancestor custody (read-only walk)", () => {
  test.skipIf(windows)("accepts a trusted chain and refuses the lowest ancestor others can write", async () => {
    await using root = await tmpdir("peer-ancestors-")
    const io = await backend()
    try {
      const outer = join(root.path, "outer"),
        inner = join(outer, "inner")
      await mkdir(inner, { recursive: true })
      for (const dir of [root.path, outer, inner]) await chmod(dir, 0o755)
      const vault = join(inner, "vault")
      io.checkAncestors(vault)
      // Other-write and group-write are both refused, each with its own true reason; group write names its remedy.
      for (const [mode, problem] of [
        [0o757, "other accounts can write to the ancestor"],
        [
          0o775,
          `the folder's group can write to it; if that group is yours alone, run chmod g-w -- '${outer}', otherwise move the vault`,
        ],
      ] as const) {
        await chmod(outer, mode)
        const refusal = refused(() => io.checkAncestors(vault))
        expect([refusal.path, refusal.problem]).toEqual([outer, problem])
        await chmod(outer, 0o755)
      }
      io.checkAncestors(vault)
    } finally {
      io.close()
    }
  })

  test.skipIf(windows)(
    "the group-write remedy is a command a POSIX shell runs as shown, for an ordinary name and a shell-sensitive one",
    async () => {
      await using root = await tmpdir("peer-ancestor-quote-")
      const io = await backend()
      try {
        // A decoy that an unquoted or double-quoted `$HOME` would reach instead of the named folder.
        for (const name of ["Fixture-plain", "Fixture $HOME 'q' `x`"]) {
          const outer = join(root.path, name)
          await mkdir(join(outer, "inner"), { recursive: true })
          for (const dir of [root.path, outer, join(outer, "inner")]) await chmod(dir, 0o755)
          await chmod(outer, 0o775)
          const problem = refused(() => io.checkAncestors(join(outer, "inner", "vault"))).problem
          const command = /run (chmod g-w -- '(?:[^']|'\\'')*')/.exec(problem)?.[1]
          expect([name, command]).toEqual([name, `chmod g-w -- '${outer.replaceAll("'", "'\\''")}'`])
          const shell = Bun.spawnSync(["sh", "-c", command!], { stdout: "pipe", stderr: "pipe" })
          expect([name, shell.exitCode]).toEqual([name, 0])
          // The named folder, and only it, lost group write: the walk now passes.
          io.checkAncestors(join(outer, "inner", "vault"))
        }
      } finally {
        io.close()
      }
    },
  )

  test.skipIf(!root0)(
    "root lane: a foreign-owned ancestor is refused; the root-owned control is accepted",
    async () => {
      await using root = await tmpdir("peer-ancestor-owner-")
      const io = await backend()
      try {
        const outer = join(root.path, "outer"),
          inner = join(outer, "inner")
        await mkdir(inner, { recursive: true })
        for (const dir of [root.path, outer, inner]) await chmod(dir, 0o755)
        await chown(outer, 65534, 65534)
        expect(refused(() => io.checkAncestors(join(inner, "vault"))).path).toBe(outer)
        await chown(outer, 0, 0)
        io.checkAncestors(join(inner, "vault"))
      } finally {
        io.close()
      }
    },
  )

  test("ownership of a folder enrollment would create in: this account's own folder is; a link to it is refused", async () => {
    await using root = await tmpdir("peer-own-folder-")
    const io = await backend()
    try {
      const own = join(root.path, "own")
      await mkdir(own)
      expect(io.ownedByUser(own)).toBe(true)
      const alias = join(root.path, "alias")
      await symlink(own, alias, windows ? "junction" : "dir")
      expect(refused(() => io.ownedByUser(alias)).path).toBe(alias)
      // Not a folder: a file of this account's own is refused, never taken as a folder to make a vault parent in.
      const file = join(root.path, "file")
      await Bun.write(file, "Fixture")
      expect(refused(() => io.ownedByUser(file)).path).toBe(file)
      // The tail's held proof reads the name itself: the link is refused where the folder it leads to is proved. A
      // folder not the child of the one proved before it is refused too.
      const walk = windows ? { ancestors: false } : {} // TEST-ONLY: Windows' scratch chain is unsafe (see above).
      if (!windows) for (const dir of [root.path, own]) await chmod(dir, 0o755)
      expect(await tailProof(root.path, [root.path, own], walk)).toBe("proved")
      expect(await tailProof(alias, [alias], walk)).toMatchObject({ path: alias })
      const elsewhere = join(root.path, "elsewhere")
      await mkdir(elsewhere)
      if (!windows) await chmod(elsewhere, 0o755)
      expect(await tailProof(own, [own, elsewhere], walk)).toEqual({ path: elsewhere, problem: "the folder changed" })
      if (root0) {
        // Root lane: another account's folder is not this account's own; the root-owned control is.
        await chown(own, 65534, 65534)
        expect(io.ownedByUser(own)).toBe(false)
        await chown(own, 0, 0)
        expect(io.ownedByUser(own)).toBe(true)
      }
    } finally {
      io.close()
    }
  })

  test.skipIf(!root0)("root lane: enrollment's nearest folder owned by another account is unsafe", async () => {
    await using root = await tmpdir("peer-own-custody-")
    const own = join(root.path, "base")
    await mkdir(own)
    await chmod(root.path, 0o755)
    await chmod(own, 0o755)
    expect(await tailProof(own, [own])).toBe("proved")
    await chown(own, 65534, 65534)
    expect(await tailProof(own, [own])).toEqual({ path: own, problem: "the folder is not this account's own" })
  })

  test.skipIf(!windows)(
    "Windows: protected ancestors pass, create-only and denied or inherit-only grants pass, change rights refuse",
    async () => {
      await using root = await tmpdir("peer-ancestors-")
      const io = await backend()
      try {
        const outer = join(root.path, "outer"),
          inner = join(outer, "inner")
        io.directory(outer, true)
        io.directory(inner, true)
        const vault = join(inner, "vault")
        // The authorized scratch chain grants Authenticated Users Modify: the first unprotected folder is refused.
        const baseline = refused(() => io.checkAncestors(vault))
        expect(baseline.path).toBe(root.path)
        expect(baseline.message).toContain("other accounts can write to the ancestor")
        const allowed = ["(AD)", "(WD)", "(R)", "(RX)", "(OI)(CI)(IO)(F)"]
        const unsafe = ["(DE)", "(DC)", "(WDAC)", "(WO)", "(WA)", "(WEA)", "(W)", "(M)", "(F)", "(GW)", "(GA)"]
        for (const rights of [...allowed, ...unsafe]) {
          icacls(outer, "/grant", users(rights))
          const refusal = refused(() => io.checkAncestors(vault))
          expect([rights, refusal.path]).toEqual([rights, unsafe.includes(rights) ? outer : root.path])
          icacls(outer, "/remove:g", USERS)
        }
        icacls(outer, "/deny", users("(DE)"))
        expect(refused(() => io.checkAncestors(vault)).path).toBe(root.path)
        icacls(outer, "/remove:d", USERS)
        await widenDirectory(outer)
        expect(refused(() => io.checkAncestors(vault)).path).toBe(outer)
      } finally {
        io.close()
      }
    },
  )

  test.skipIf(!windows)(
    "Windows: a substituted drive of a protected folder still meets its real writable ancestor",
    async () => {
      await using root = await tmpdir("peer-ancestor-subst-")
      const io = await backend()
      const letter = [..."QRSTUVWXYZ"].find((item) => !existsSync(`${item}:\\`))
      if (!letter) throw new Error("No free drive letter for the substitution fixture")
      const inner = join(root.path, "outer", "inner")
      io.directory(join(root.path, "outer"), true)
      io.directory(inner, true)
      io.directory(join(inner, "vault"), true)
      const mapped = Bun.spawnSync(["subst", `${letter}:`, inner])
      if (mapped.exitCode !== 0) throw new Error(`subst failed: ${mapped.stderr.toString()}`)
      try {
        // The string chain alone looks safe: the substituted root is the protected folder.
        io.checkAncestors(`${letter}:\\vault`)
        const refusal = await Store.open(`${letter}:\\vault`, { repair: true }).then(
          (vault) => {
            vault.close()
            return null
          },
          (error: unknown) => error,
        )
        if (!(refusal instanceof Store.RepairRefused)) throw new Error(`Expected refusal, got ${String(refusal)}`)
        expect(refusal.path).toBe(io.canonical(root.path).canonicalPath)
      } finally {
        Bun.spawnSync(["subst", `${letter}:`, "/d"])
        io.close()
      }
    },
  )
})

describe("vault custody for new or extended authority (Store.open ancestors, Store.custody)", () => {
  const attempt = (path: string, options: Parameters<typeof Store.open>[1]) =>
    Store.open(path, options).then(
      (vault) => {
        vault.close()
        return null
      },
      (error: unknown) => error,
    )
  function custodyRefused(error: unknown): Store.CustodyRefused {
    if (error instanceof Store.CustodyRefused) return error
    throw new Error(`Expected a custody refusal, got ${String(error)}`)
  }

  test("a new vault is walked from its real parent and refused before anything is created", async () => {
    await using root = await tmpdir("peer-custody-new-")
    const io = await backend()
    try {
      const outer = join(root.path, "outer")
      // Windows: the walk passes the protected parent and meets the fixture's own folder, inheriting scratch's grant.
      if (windows) io.directory(outer, true)
      else {
        await mkdir(outer)
        await chmod(outer, 0o757)
      }
      const unsafeAt = io.canonical(windows ? root.path : outer).canonicalPath
      const vault = join(outer, "Fixture-vault")
      const refusal = custodyRefused(await attempt(vault, { create: true, ancestors: true }))
      expect([refusal.path, refusal.problem, refusal.cause]).toEqual([
        unsafeAt,
        "other accounts can write to the ancestor",
        "vault", // A StoreError: the service maps it to its fixed vault fact, never a path.
      ])
      expect(refusal.message).toContain("Move the vault beneath folders no other account can change")
      expect(existsSync(vault)).toBe(false)
      // Opposite: the same open without the walk creates it, so the refusal comes from the walk alone.
      expect(await attempt(vault, { create: true })).toBeNull()
      expect(existsSync(vault)).toBe(true)
      if (!windows) {
        await rm(vault, { recursive: true })
        await chmod(outer, 0o755)
        expect(await attempt(vault, { create: true, ancestors: true })).toBeNull() // Linux healthy control.
        expect(existsSync(vault)).toBe(true)
      }
    } finally {
      io.close()
    }
  })

  test("an existing vault: the walk refuses at its unsafe folder, and Store.custody reports the same read-only", async () => {
    await using root = await tmpdir("peer-custody-existing-")
    const f = await storeFixture(root.path)
    f.vault.close()
    const io = await backend()
    try {
      if (!windows) await chmod(root.path, 0o757)
      const unsafeAt = io.canonical(root.path).canonicalPath
      expect(custodyRefused(await attempt(f.vault.path, { ancestors: true })).path).toBe(unsafeAt)
      const unsafe = { type: "unsafe" as const, path: unsafeAt, problem: "other accounts can write to the ancestor" }
      expect(await Store.custody(f.vault.path)).toEqual(unsafe)
      // A vault that does not exist yet is reported from its real parent, creating nothing.
      expect(await Store.custody(join(root.path, "Fixture-new"))).toEqual(unsafe)
      expect(existsSync(join(root.path, "Fixture-new"))).toBe(false)
      if (!windows) {
        await chmod(root.path, 0o700)
        expect(await Store.custody(f.vault.path)).toEqual({ type: "safe" })
        expect(await attempt(f.vault.path, { ancestors: true })).toBeNull()
      }
    } finally {
      io.close()
    }
  })

  test.skipIf(!windows)(
    "Windows: a new vault's parent cannot become a junction until the vault exists in it",
    async () => {
      await using root = await tmpdir("peer-custody-hold-")
      const parent = join(root.path, "parent")
      await mkdir(parent)
      const vault = join(parent, "Fixture-vault")
      // Another account's create-file (FILE_WRITE_DATA) open of an EMPTY folder can set a mount point on it; share checks
      // do not depend on the principal, so this process's own write-data open stands in for that account.
      const during: number[] = []
      const store = await Store.open(vault, {
        create: true,
        controls: { cut: (name) => void (name === "vault-parent-held" && during.push(writeDataOpen(parent))) },
      })
      store.close()
      expect(during).toEqual([32]) // ERROR_SHARING_VIOLATION while held.
      expect(existsSync(vault)).toBe(true) // Created inside the held folder.
      expect(writeDataOpen(parent)).toBe(0) // Released: the same open now succeeds (on a non-empty folder).
    },
  )

  test.skipIf(!windows)(
    "Windows: a vault under Straße is opened by its own spelling and a case alias reaches it; STRASSE is another folder",
    async () => {
      await using root = await tmpdir("peer-custody-fold-")
      const io = await backend()
      try {
        // NTFS's case rule does not expand ß, so these are two folders; JavaScript's fold would name both STRASSE.
        const real = join(root.path, "Straße"),
          alias = join(root.path, "STRAßE"),
          lookalike = join(root.path, "STRASSE")
        await mkdir(real)
        await mkdir(lookalike)
        const store = await Store.open(join(real, "vault"), { create: true })
        try {
          expect(store.path).toBe(io.canonical(join(real, "vault")).canonicalPath)
          expect(store.path.endsWith("\\Straße\\vault")).toBe(true)
          expect([existsSync(join(real, "vault", "leases")), existsSync(join(lookalike, "vault"))]).toEqual([
            true,
            false,
          ])
          // The same folder through a case alias, versus the distinct lookalike.
          io.directory(join(lookalike, "vault"), true)
          expect([store.locates(join(alias, "vault")), store.locates(join(lookalike, "vault"))]).toEqual([true, false])
        } finally {
          store.close()
        }
        const again = await Store.open(join(alias, "vault"))
        again.close()
        expect(again.path).toBe(store.path)
        // The parent-folder walk reads Straße itself, by its own spelling (it inherits the scratch chain's grant), as
        // for any other name; repair's walk too. Neither stops at a folded spelling that names another folder.
        const unsafe = { path: io.canonical(real).canonicalPath, problem: "other accounts can write to the ancestor" }
        expect(await Store.custody(join(real, "vault"))).toEqual({ type: "unsafe", ...unsafe })
        const repair = await attempt(join(real, "vault"), { repair: true })
        expect(repair instanceof Store.RepairRefused && { path: repair.path, problem: repair.problem }).toEqual(unsafe)
      } finally {
        io.close()
      }
    },
  )

  test.skipIf(!caseSensitiveFolders)(
    "Windows (capability: per-folder case sensitivity): Vault and vault are two vaults, each opened as spelled",
    async () => {
      await using root = await tmpdir("peer-custody-sensitive-")
      const folder = await sensitiveFolder(join(root.path, "sensitive"))
      const upper = await Store.open(join(folder, "Vault"), { create: true })
      const lower = await Store.open(join(folder, "vault"), { create: true })
      try {
        expect([upper.path.endsWith("\\sensitive\\Vault"), lower.path.endsWith("\\sensitive\\vault")]).toEqual([
          true,
          true,
        ])
        expect([upper.locates(join(folder, "Vault")), upper.locates(join(folder, "vault"))]).toEqual([true, false])
        expect((await readdir(folder)).sort()).toEqual(["Vault", "vault"])
      } finally {
        upper.close()
        lower.close()
      }
    },
  )

  test("a resolved path is the handle's own spelling: a case alias reaches it, never an upper-cased name", async () => {
    await using root = await tmpdir("peer-spelling-")
    const io = await backend()
    try {
      const home = join(root.path, "Fixture-Home")
      await mkdir(home)
      const bound = io.canonical(home)
      expect(bound.canonicalPath.endsWith(`${windows ? "\\" : "/"}Fixture-Home`)).toBe(true)
      // Windows: the same folder named in another case resolves to the same spelling (Linux has no such alias).
      if (windows) expect(io.canonical(join(root.path, "FIXTURE-HOME"))).toEqual(bound)
    } finally {
      io.close()
    }
  })

  test.skipIf(windows && !caseSensitiveFolders)(
    "case twins are two homes with two leases; an alias of one contends for its lease (Windows: per-folder case sensitivity)",
    async () => {
      await using root = await tmpdir("peer-lease-twins-")
      // Linux names are case-sensitive everywhere; on Windows the twins need a case-sensitive folder.
      const folder = windows ? await sensitiveFolder(join(root.path, "sensitive")) : root.path
      const homes = ["Fixture-home", "fixture-home"].map((name) => join(folder, name))
      for (const home of homes) await mkdir(home)
      const alias = join(root.path, "Fixture-alias")
      await symlink(homes[0]!, alias, windows ? "junction" : "dir")
      const vault = await Store.open(join(root.path, "Fixture-vault"), { create: true })
      try {
        const first = vault.lease(homes[0]!, holder("service"))
        const second = vault.lease(homes[1]!, holder("service"))
        expect(["type" in first, "type" in second]).toEqual([false, false])
        // Opposite: the first home again through an alias is the same home, and its lease is held.
        expect(vault.lease(alias, holder("service"))).toMatchObject({ type: "busy" })
      } finally {
        vault.close()
      }
    },
  )

  test.skipIf(windows)(
    "Linux: a live folder whose name ends like procfs's unlinked marker is reported unproved, never deleted",
    async () => {
      await using root = await tmpdir("peer-deleted-suffix-")
      if (!windows) await chmod(root.path, 0o700)
      const odd = join(root.path, "Fixture-vault (deleted)"),
        plain = join(root.path, "Fixture-vault")
      await mkdir(odd, { mode: 0o700 })
      await mkdir(plain, { mode: 0o700 })
      expect(await Store.custody(odd)).toEqual({
        type: "unsafe",
        path: odd,
        problem: "the folder could not be proved current",
      })
      expect(await Store.custody(plain)).toEqual({ type: "safe" }) // The same chain, an ordinary name.
    },
  )

  test.skipIf(windows)(
    "Linux: at attach, the vault locator must name the opened root by object; a new folder at its old name is refused",
    async () => {
      await using root = await tmpdir("peer-attach-object-")
      const f = await storeFixture(root.path)
      try {
        f.leaseA.release()
        const lease = f.vault.lease(f.pathsA.home, holder("service"))
        if ("type" in lease) throw new Error("Fixture lease unexpectedly busy")
        // Opposite first: the reference names the opened root, and attach proceeds.
        const provider = f.vault.attach(f.referenceA, f.pathsA, lease, f.clock)
        if ("type" in provider) throw new Error("Fixture attach unexpectedly busy")
        // The opened root moves away and a new folder takes its exact name: the same spelling, another object.
        await rename(f.vault.path, `${f.vault.path}-moved`)
        await mkdir(f.vault.path, { mode: 0o700 })
        let refusal: unknown
        try {
          f.vault.attach(f.referenceA, f.pathsA, lease, f.clock)
        } catch (error) {
          refusal = error
        }
        expect(refusal instanceof Store.StoreError && [refusal.cause, refusal.message]).toEqual([
          "home-mismatch",
          "The enrollment reference does not name this commissioned home and vault",
        ])
        expect(await readdir(f.vault.path)).toEqual([]) // Nothing read or written through the new folder.
      } finally {
        f.vault.close()
      }
    },
  )

  test("C-4: a case-only rename of the bound data folder is a rename; an alias of it is the same folder", async () => {
    await using root = await tmpdir("peer-case-rename-")
    const f = await storeFixture(root.path)
    try {
      // Opposite first: an alias of the bound data folder resolves to it, and attach proceeds.
      const alias = join(root.path, "Fixture-data-alias")
      await symlink(f.pathsA.data, alias, windows ? "junction" : "dir")
      expect("type" in f.vault.attach(f.referenceA, { ...f.pathsA, data: alias }, f.leaseA, f.clock)).toBe(false)
      // The same folder object, renamed by case alone, no longer matches its binding.
      const renamed = join(dirname(f.pathsA.data), "Opencode")
      renameSync(f.pathsA.data, renamed)
      let refusal: unknown
      try {
        f.vault.attach(f.referenceA, { ...f.pathsA, data: renamed }, f.leaseA, f.clock)
      } catch (error) {
        refusal = error
      }
      expect(refusal instanceof Store.StoreError && [refusal.cause, refusal.message]).toEqual([
        "home-mismatch",
        "The actual home, data or state folder does not match its binding",
      ])
    } finally {
      f.vault.close()
    }
  })

  test.skipIf(windows && !caseSensitiveFolders)(
    "containment is exact: a database under the home's case twin is outside it (Windows: per-folder case sensitivity)",
    async () => {
      await using root = await tmpdir("peer-db-twin-")
      const folder = windows ? await sensitiveFolder(join(root.path, "sensitive")) : root.path
      const home = join(folder, "Fixture-home"),
        twin = join(folder, "fixture-home")
      for (const path of [home, twin]) await mkdir(join(path, "data"), { recursive: true })
      expect(await Store.checkDatabase(home, join(twin, "data", "Fixture.db"))).toBe(
        "The service database is not inside this home's folder",
      )
      expect(await Store.checkDatabase(home, join(home, "data", "Fixture.db"))).toBeUndefined()
    },
  )

  test("database containment compares exact final spellings: a lookalike sibling of the home is outside it", async () => {
    await using root = await tmpdir("peer-db-lookalike-")
    // The Kelvin sign and K differ on NTFS and on Linux; a lower-casing comparison would merge them.
    const home = join(root.path, "Fixture-K"),
      lookalike = join(root.path, "Fixture-\u212a")
    await mkdir(home)
    await mkdir(lookalike)
    expect(await Store.checkDatabase(home, join(lookalike, "Fixture.db"))).toBe(
      "The service database is not inside this home's folder",
    )
    expect(await Store.checkDatabase(home, join(home, "Fixture.db"))).toBeUndefined()
  })

  test("the walked folder is the one used: a vault alias emptied after the walk is never recreated at its name", async () => {
    await using root = await tmpdir("peer-custody-name-")
    const io = await backend()
    try {
      // A private vault reached through an alias in a folder other accounts may change (on Linux, mode 0777).
      const real = join(root.path, "Fixture-real")
      const others = join(root.path, "others")
      io.directory(real, true)
      await mkdir(others)
      if (!windows) await chmod(others, 0o777)
      const name = join(others, "Fixture-vault")
      await symlink(real, name, windows ? "junction" : "dir")
      const expected = io.canonical(real).canonicalPath
      // Such an account could remove the alias between the walk and the first write. Windows' walk refuses at the
      // scratch chain, so there the same binding is checked without it.
      const store = await Store.open(name, {
        create: true,
        ancestors: !windows,
        controls: { cut: (cut) => void (cut === "vault-resolved" && unlinkSync(name)) },
      })
      store.close()
      expect(store.path).toBe(expected)
      expect(existsSync(name)).toBe(false) // Not recreated under the folder the walk never covered.
      expect(existsSync(join(real, "leases"))).toBe(true)
    } finally {
      io.close()
    }
  })

  test.skipIf(!windows)("Windows: a locator names the opened vault by object, never by folded spelling", async () => {
    await using root = await tmpdir("peer-locates-fold-")
    const io = await backend()
    try {
      const real = join(root.path, "STRASSE"),
        lookalike = join(root.path, "Straße")
      await mkdir(real)
      const store = await Store.open(join(real, "vault"), { create: true })
      try {
        // Created after the open: NTFS keeps two folders, though JavaScript's fold would merge their names.
        await mkdir(lookalike)
        io.directory(join(lookalike, "vault"), true)
        expect([
          store.locates(join(real, "vault")),
          store.locates(join(lookalike, "vault")),
          store.locates(join(root.path, "Fixture-missing")),
        ]).toEqual([true, false, false])
      } finally {
        store.close()
      }
    } finally {
      io.close()
    }
  })

  test("a not-found code proves absence only from the initial path open, never from a later name query", async () => {
    await using root = await tmpdir("peer-missing-op-")
    const io = await backend()
    try {
      const vault = join(root.path, "Fixture-vault")
      io.directory(vault, true)
      const bound = io.canonical(vault)
      let fault: Store.BackendError | undefined
      const faulty: Store.Backend = {
        ...io,
        canonical: (path) => {
          if (fault) throw fault
          return io.canonical(path)
        },
      }
      const store = new Store.Vault(bound.canonicalPath, faulty, {}, bound.platformObjectIdentity)
      expect(store.locates(vault)).toBe(true)
      fault = new Store.BackendError(windows ? "open" : "binding-open", 2)
      expect(store.locates(vault)).toBe(false)
      // The same code from a query after the open succeeded (the final-path read) is unproved, not absence.
      fault = new Store.BackendError(windows ? "canonical-path" : "filesystem", 2)
      expect(store.locates(vault)).toBeUndefined()
    } finally {
      io.close()
    }
  })

  test("an existing vault that disappears after it was resolved is refused, never recreated", async () => {
    await using root = await tmpdir("peer-custody-gone-")
    const io = await backend()
    try {
      const vault = join(root.path, "Fixture-vault")
      io.directory(vault, true)
      const outcome = await attempt(vault, {
        create: true,
        controls: { cut: (name) => void (name === "vault-resolved" && rmdirSync(vault)) },
      })
      expect([outcome instanceof Error, existsSync(vault)]).toEqual([true, false])
      // Control: the same open with the vault left in place succeeds.
      io.directory(vault, true)
      expect(await attempt(vault, { create: true })).toBeNull()
    } finally {
      io.close()
    }
  })

  test("a new vault is created only in the held, walked parent: a same-name replacement is refused", async () => {
    await using root = await tmpdir("peer-custody-replace-")
    const parent = join(root.path, "parent"),
      moved = join(root.path, "parent-moved")
    await mkdir(parent)
    const vault = join(parent, "Fixture-vault")
    // Another account with rights over the chain swaps the parent for a same-named folder while it is held.
    const seen: string[] = []
    const replace = () => {
      try {
        renameSync(parent, moved)
        mkdirSync(parent)
        seen.push("replaced")
      } catch (error) {
        seen.push((error as NodeJS.ErrnoException).code ?? "unknown")
      }
    }
    const outcome = await attempt(vault, {
      create: true,
      controls: { cut: (name) => void (name === "vault-parent-held" && replace()) },
    })
    if (windows) {
      // The hold refuses delete sharing, so the folder cannot be renamed until the vault exists in it.
      expect(seen).toEqual([expect.stringMatching(/^(EBUSY|EPERM|EACCES)$/)])
      expect([outcome, existsSync(vault)]).toEqual([null, true])
      renameSync(parent, moved) // Control: released, the same rename succeeds.
      expect(existsSync(join(moved, "Fixture-vault"))).toBe(true)
    } else {
      // Without a hold primitive, the held folder's identity is rechecked before and after the create.
      expect(seen).toEqual(["replaced"])
      expect(custodyRefused(outcome).problem).toBe("the folder changed")
      expect([await readdir(parent), await readdir(moved)]).toEqual([[], []])
    }
  })
})

describe("store repair under the existing lease and guard", () => {
  async function prepared(prefix: string) {
    const root = await tmpdir(prefix)
    const f = await storeFixture(root.path)
    f.vault.close() // Release the fixture's own leases; repair must acquire the existing healthy one itself.
    const io = await backend()
    const home = io.canonical(f.pathsA.home).canonicalPath
    io.close()
    // `plain` names files for the independent tools; `real` is the store's canonical form, as its errors report.
    const layout = (vault: string) => ({
      registry: join(vault, "registry.json"),
      guard: join(vault, "registry.lock"),
      keyA: join(vault, "keys", `${InterlinkNetworkIdentity.keyID(f.a.home.nodePublic)}.pk8`),
      keyB: join(vault, "keys", `${InterlinkNetworkIdentity.keyID(f.b.home.nodePublic)}.pk8`),
      anchor: join(vault, "keys", `${InterlinkNetworkIdentity.keyID(f.a.enroll.nodePublic)}.pk8`),
      leaseA: leaseFile(vault, home),
      leases: join(vault, "leases"),
    })
    const paths = layout(join(root.path, "vault"))
    const real = layout(f.vault.path)
    const store = await Store.open(f.vault.path)
    return {
      f,
      paths,
      real,
      store,
      lease: (home = f.pathsA.home) => store.lease(home, holder(), true),
      async [Symbol.asyncDispose]() {
        store.close()
        await root[Symbol.asyncDispose]()
      },
    }
  }
  const held = (value: Store.HomeLease | { type: "busy" }) => {
    if ("type" in value) throw new Error("Unexpected busy")
    return value
  }

  test("a healthy store changes nothing; the exact registry and home key are tightened, never a sibling's", async () => {
    await using s = await prepared("peer-repair-store-")
    const diagnostic = s.paths.leaseA.replace(/\.lock$/, ".json")
    const before = await readFile(diagnostic)
    const lease = held(s.lease())
    expect(s.store.repairPermissions(lease, s.f.pathsA, s.f.referenceA)).toEqual({
      registryTightened: false,
      keyTightened: false,
    })
    expect(await readFile(diagnostic)).toEqual(before) // The existing lease is used, not re-described.
    for (const file of [s.paths.registry, s.paths.keyA, s.paths.keyB, s.paths.anchor]) await damage(file, "wide")
    const sibling = await observe(s.paths.keyB),
      anchor = await observe(s.paths.anchor)
    expect(s.store.repairPermissions(lease, s.f.pathsA, s.f.referenceA)).toEqual({
      registryTightened: true,
      keyTightened: true,
    })
    expect(isPrivate(await observe(s.paths.registry))).toBe(true)
    expect(isPrivate(await observe(s.paths.keyA))).toBe(true)
    expect(await observe(s.paths.keyB)).toEqual(sibling)
    expect(await observe(s.paths.anchor)).toEqual(anchor)
  })

  test("a start holding the home lease makes repair Busy and nothing changes until it releases", async () => {
    await using s = await prepared("peer-repair-busy-")
    await damage(s.paths.registry, "wide")
    const damaged = await observe(s.paths.registry)
    const other = await Store.open(s.store.path)
    try {
      const start = held(other.lease(s.f.pathsA.home, holder("service")))
      expect(s.lease()).toMatchObject({ type: "busy" })
      expect(await observe(s.paths.registry)).toEqual(damaged)
      start.release()
    } finally {
      other.close()
    }
    expect(s.store.repairPermissions(held(s.lease()), s.f.pathsA, s.f.referenceA)).toMatchObject({
      registryTightened: true,
    })
  })

  test("a lease for another home, or a released lease, cannot change this home's custody", async () => {
    await using s = await prepared("peer-repair-before-lease-")
    await damage(s.paths.registry, "wide")
    await damage(s.paths.keyA, "wide")
    const registry = await observe(s.paths.registry),
      key = await observe(s.paths.keyA)
    const other = held(s.lease(s.f.pathsB.home))
    expect(() => s.store.repairPermissions(other, s.f.pathsA, s.f.referenceA)).toThrow("not the leased home")
    const released = held(s.lease())
    released.release()
    expect(() => s.store.repairPermissions(released, s.f.pathsA, s.f.referenceA)).toThrow("lease is unavailable")
    expect(await observe(s.paths.registry)).toEqual(registry)
    expect(await observe(s.paths.keyA)).toEqual(key)
    // Control: the same damaged store with the exact healthy lease is repaired.
    expect(s.store.repairPermissions(held(s.lease()), s.f.pathsA, s.f.referenceA)).toEqual({
      registryTightened: true,
      keyTightened: true,
    })
  })

  test("an unhealthy or missing lease, or an unhealthy guard, is refused and never recreated", async () => {
    await using s = await prepared("peer-repair-namespace-")
    await damage(s.paths.registry, "wide")
    const registry = await observe(s.paths.registry)
    await damage(s.paths.leaseA, "wide")
    expect(refused(() => s.lease()).path).toBe(s.real.leaseA)
    const home = join(s.f.root, "home-never-leased")
    await mkdir(home)
    const absent = refused(() => s.lease(home))
    expect(absent.message).toContain("healthy existing home lease could not be secured")
    expect(await readdir(s.paths.leases)).not.toContain(absent.path.split(/[\\/]/).pop())
    const lease = held(s.lease(s.f.pathsB.home))
    await damage(s.paths.guard, "wide")
    expect(refused(() => s.store.repairPermissions(lease, s.f.pathsB, s.f.referenceB)).path).toBe(s.real.guard)
    expect(await observe(s.paths.registry)).toEqual(registry)
  })

  test("a later refusal names exactly what was already tightened", async () => {
    await using s = await prepared("peer-repair-partial-")
    await damage(s.paths.registry, "wide")
    await damage(s.paths.keyA, "wide")
    const extra = `${s.paths.keyA}.extra`
    await link(s.paths.keyA, extra)
    const key = await observe(s.paths.keyA)
    const lease = held(s.lease())
    let error: unknown
    try {
      s.store.repairPermissions(lease, s.f.pathsA, s.f.referenceA)
    } catch (cause) {
      error = cause
    }
    if (!(error instanceof Store.RepairIncomplete)) throw new Error(`Expected incomplete repair, got ${String(error)}`)
    expect(error.tightened).toEqual([s.real.registry])
    expect(error.message).toContain("hard link")
    expect(error.message).toContain(JSON.stringify(s.real.registry))
    expect(error.message).not.toContain("home key was among them")
    // The refused key was not inspected, so its secrecy is unverified, not claimed exposed or repaired.
    expect(error.message).toContain("This home key's custody could not be verified, so its secrecy cannot be assured")
    expect(isPrivate(await observe(s.paths.registry))).toBe(true)
    expect(await observe(s.paths.keyA)).toEqual(key)
    await unlink(extra)
    await damage(s.paths.registry, "wide")
    const wrong = { ...s.f.referenceA, bindingID: s.f.referenceB.bindingID }
    expect(() => s.store.repairPermissions(lease, s.f.pathsA, wrong)).toThrow(
      `Permissions already tightened before this stop: ${JSON.stringify(s.real.registry)}`,
    )
    expect(await observe(s.paths.keyA)).toEqual(key)
    // A key refused with nothing tightened before it still carries the secrecy statement.
    await link(s.paths.keyA, extra)
    expect(() => s.store.repairPermissions(lease, s.f.pathsA, s.f.referenceA)).toThrow(
      "This home key's custody could not be verified, so its secrecy cannot be assured",
    )
    await unlink(extra)
  })

  test("a native fault on the exact key, or a guard that will not release, keeps every statement", async () => {
    await using s = await prepared("peer-repair-faults-")
    const io = await backend()
    const faults = { key: true, release: false }
    // The real backend, with one native failure on the key's repair and, optionally, on releasing the registry guard.
    const faulty: Store.Backend = {
      ...io,
      repairFile: (file) => {
        if (faults.key && file === s.real.keyA) throw new Store.BackendError("Fixture repair", 5)
        return io.repairFile(file)
      },
      lock: (path, create) => {
        const release = io.lock(path, create)
        if (!release || !faults.release || !path.endsWith("registry.lock")) return release
        return () => {
          release()
          throw new Store.BackendError("Fixture release", 6)
        }
      },
    }
    // As Store.open does, the backend first holds the vault's own folders (POSIX locks require a held parent).
    for (const dir of [s.store.path, join(s.store.path, "keys"), join(s.store.path, "leases")]) io.directory(dir, false)
    const vault = new Store.Vault(s.store.path, faulty)
    const lease = held(vault.lease(s.f.pathsA.home, holder(), true))
    try {
      // Nothing tightened before the key: its own refusal still states that its secrecy is unverified.
      const alone = refused(() => vault.repairPermissions(lease, s.f.pathsA, s.f.referenceA))
      expect([alone.path, alone.problem]).toEqual([s.real.keyA, "its permissions could not be read or tightened"])
      expect(alone.message).toContain("its secrecy cannot be assured")
      // The registry tightened first, then the key fails and the guard will not release: both reasons stay.
      await damage(s.paths.registry, "wide")
      faults.release = true
      let error: unknown
      try {
        vault.repairPermissions(lease, s.f.pathsA, s.f.referenceA)
      } catch (cause) {
        error = cause
      }
      if (!(error instanceof Store.RepairIncomplete))
        throw new Error(`Expected incomplete repair, got ${String(error)}`)
      expect(error.tightened).toEqual([s.real.registry])
      for (const part of [
        "its permissions could not be read or tightened",
        "its secrecy cannot be assured",
        "The registry guard could not be released cleanly.",
      ])
        expect(error.message).toContain(part)
      // Control: without the faults the same store repairs completely.
      faults.key = faults.release = false
      await damage(s.paths.registry, "wide")
      expect(vault.repairPermissions(lease, s.f.pathsA, s.f.referenceA)).toEqual({
        registryTightened: true,
        keyTightened: false,
      })
    } finally {
      lease.release()
      io.close()
    }
  })

  test("an inspect read proves absence only from a missing registry under the guard, never a missing folder", async () => {
    await using s = await prepared("peer-snapshot-folder-")
    const io = await backend()
    for (const dir of [s.store.path, join(s.store.path, "keys"), join(s.store.path, "leases")]) io.directory(dir, false)
    let fault = false
    // The vault folder cannot be reopened after the guard is held, as when the namespace moves under the reader.
    const faulty: Store.Backend = {
      ...io,
      directory: (path, create) => {
        if (fault && path === s.store.path) throw new Store.BackendError("Fixture directory-open", 2)
        return io.directory(path, create)
      },
    }
    const vault = new Store.Vault(s.store.path, faulty)
    try {
      expect(vault.helperSnapshot(undefined)).toHaveProperty("generation") // Control: the guarded read succeeds.
      fault = true
      expect(() => vault.helperSnapshot(undefined)).toThrow("could not be reopened, so the registry's state is unknown")
    } finally {
      io.close()
    }
  })

  test.skipIf(windows)("an unsafe lease namespace is refused in repair mode, not bootstrapped", async () => {
    await using s = await prepared("peer-repair-leases-")
    const leases = s.real.leases
    await chmod(leases, 0o755)
    const refusal = await Store.open(s.store.path, { repair: true }).then(
      (vault) => {
        vault.close()
        return null
      },
      (error: unknown) => error,
    )
    if (!(refusal instanceof Store.RepairRefused)) throw new Error(`Expected refusal, got ${String(refusal)}`)
    expect(refusal.path).toBe(leases)
    await chmod(leases, 0o700)
    ;(await Store.open(s.store.path, { repair: true })).close()
  })
})
