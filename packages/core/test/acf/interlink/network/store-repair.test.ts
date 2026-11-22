// ACF: CP-ocp-114 (N-T-HELPER permission repair: actual FFI tightening and readback, refusals beside healthy controls).
import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, chown, link, mkdir, readdir, readFile, rm, rmdir, symlink, unlink } from "node:fs/promises"
import { join } from "node:path"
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
} from "./acl.fixtures.js"
import { holder, storeFixture } from "./store.fixtures.js"

const windows = process.platform === "win32"
const root0 = process.platform === "linux" && process.geteuid?.() === 0
const backend = async () =>
  windows
    ? (await import("../../../../src/acf/interlink/network/store.win32.js")).InterlinkNetworkStoreWin32.make()
    : (await import("../../../../src/acf/interlink/network/store.posix.js")).InterlinkNetworkStorePosix.make()
const bytes = new Uint8Array([7, 1, 4])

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
      for (const mode of [0o757, 0o775]) {
        await chmod(outer, mode)
        expect(refused(() => io.checkAncestors(vault)).path).toBe(outer)
        await chmod(outer, 0o755)
      }
      io.checkAncestors(vault)
    } finally {
      io.close()
    }
  })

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

describe("vault custody for new or extended authority (Store.open ancestors, Vault.custody)", () => {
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

  test("an existing vault: the walk refuses at its unsafe folder, and custody() reports the same read-only", async () => {
    await using root = await tmpdir("peer-custody-existing-")
    const f = await storeFixture(root.path)
    f.vault.close()
    const io = await backend()
    try {
      if (!windows) await chmod(root.path, 0o757)
      const unsafeAt = io.canonical(root.path).canonicalPath
      expect(custodyRefused(await attempt(f.vault.path, { ancestors: true })).path).toBe(unsafeAt)
      const store = await Store.open(f.vault.path)
      try {
        expect(store.custody()).toEqual({
          type: "unsafe",
          path: unsafeAt,
          problem: "other accounts can write to the ancestor",
        })
        if (!windows) {
          await chmod(root.path, 0o700)
          expect(store.custody()).toEqual({ type: "safe" })
          expect(await attempt(f.vault.path, { ancestors: true })).toBeNull()
        }
      } finally {
        store.close()
      }
    } finally {
      io.close()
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
    expect(isPrivate(await observe(s.paths.registry))).toBe(true)
    expect(await observe(s.paths.keyA)).toEqual(key)
    await unlink(extra)
    await damage(s.paths.registry, "wide")
    const wrong = { ...s.f.referenceA, bindingID: s.f.referenceB.bindingID }
    expect(() => s.store.repairPermissions(lease, s.f.pathsA, wrong)).toThrow(
      `Permissions already tightened before this stop: ${JSON.stringify(s.real.registry)}`,
    )
    expect(await observe(s.paths.keyA)).toEqual(key)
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
