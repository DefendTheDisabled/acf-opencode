// ACF: CP-ocp-114 (native allocation gate, private-object rejection and bounded registry CAS).
import { expect, test } from "bun:test"
import { link, readdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "../../../fixture/tmpdir.js"
import { InterlinkNetworkStore } from "../../../../src/acf/interlink/network/store.js"
import { InterlinkNetworkCodec } from "../../../../src/acf/interlink/network/codec.js"
import { candidate, publish, storeFixture } from "./store.fixtures.js"

const backend = async () =>
  process.platform === "win32"
    ? (await import("../../../../src/acf/interlink/network/store.win32.js")).InterlinkNetworkStoreWin32.make()
    : (await import("../../../../src/acf/interlink/network/store.posix.js")).InterlinkNetworkStorePosix.make()

test("a caught pre-replace failure removes only its own temp, while write-once collisions remain before publication", async () => {
  await using root = await tmpdir("peer-own-temp-")
  let armed = false
  const f = await storeFixture(root.path, {
    cut: (name) => {
      if (armed && name === "before-replace") throw new Error("Fixture pre-replace fault")
    },
  })
  try {
    armed = true
    expect(() =>
      f.vault.publish(
        f.leaseA,
        "1",
        candidate(f, (p) => p),
      ),
    ).toThrow("Fixture pre-replace fault")
    expect((await readdir(join(root.path, "vault"))).some((name) => name.includes(".tmp."))).toBe(false)
    armed = false
    try {
      f.vault.writeKey(f.leaseA, f.pathsA, f.a.home.nodePrivate)
      throw new Error("Write-once collision unexpectedly succeeded")
    } catch (error) {
      expect(error).toMatchObject({ operation: "replace", phase: "before" })
    }
    expect((await readdir(join(root.path, "vault", "keys"))).some((name) => name.includes(".tmp."))).toBe(false)
    const read = f.vault.read()
    if ("type" in read) throw new Error("Unexpected busy")
    expect(read.registry.generation).toBe("1")
    read.release()
  } finally {
    f.vault.close()
  }
})

test("the actual native read accepts cap-1/cap and rejects cap+1 at its size-before-allocation gate", async () => {
  await using root = await tmpdir("peer-native-cap-")
  const io = await backend()
  const directory = join(root.path, "private")
  io.directory(directory, true)
  const release = io.lock(join(directory, "registry.lock"))
  if (!release) throw new Error("Unexpected busy")
  try {
    const file = join(directory, "fixture.bin")
    for (const size of [InterlinkNetworkStore.MAX_REGISTRY_BYTES - 1, InterlinkNetworkStore.MAX_REGISTRY_BYTES]) {
      io.write(file, new Uint8Array(size), true)
      expect(io.read(file, InterlinkNetworkStore.MAX_REGISTRY_BYTES).byteLength).toBe(size)
    }
    io.write(file, new Uint8Array(InterlinkNetworkStore.MAX_REGISTRY_BYTES + 1), true)
    try {
      io.read(file, InterlinkNetworkStore.MAX_REGISTRY_BYTES)
      throw new Error("Oversize native read unexpectedly succeeded")
    } catch (error) {
      expect(error).toMatchObject({ operation: "read", code: "oversize" })
    }
    // That exact native error precedes the data Buffer allocation; a later parser-size failure cannot satisfy it.
  } finally {
    release()
    io.close()
  }
})

test("private objects reject hardlinks and reparse/symlink aliases, while home-folder aliases resolve", async () => {
  await using root = await tmpdir("peer-private-alias-")
  const io = await backend()
  const directory = join(root.path, "private"),
    alias = join(root.path, "alias")
  io.directory(directory, true)
  const release = io.lock(join(directory, "registry.lock"))
  if (!release) throw new Error("Unexpected busy")
  try {
    const file = join(directory, "fixture.bin"),
      hard = join(directory, "hard.bin")
    io.write(file, new Uint8Array([1, 2, 3]), true)
    expect([...io.read(file, 3)]).toEqual([1, 2, 3])
    await link(file, hard)
    expect(() => io.read(hard, 3)).toThrow()
    expect(() => io.read(file, 3)).toThrow() // Neither name becomes safe merely by being the original name.
    await symlink(directory, alias, process.platform === "win32" ? "junction" : "dir")
    expect(io.canonical(alias)).toEqual(io.canonical(directory))
    expect(() => io.directory(alias, false)).toThrow()
  } finally {
    release()
    io.close()
  }
})

test("an exact-8MiB generation persists, but cap+1 preserves the old complete generation", async () => {
  await using root = await tmpdir("peer-registry-cap-")
  const f = await storeFixture(root.path)
  try {
    const opaque = `host_${"b".repeat(51)}a`
    const empty = {
      ...candidate(f, (profile) => profile),
      profiles: { ...f.registry.profiles, [opaque]: { profile: "fixture-unsupported", state: "retired", padding: "" } },
    }
    const size = Buffer.byteLength(InterlinkNetworkCodec.canonical(empty))
    const padding = "p".repeat(InterlinkNetworkStore.MAX_REGISTRY_BYTES - size)
    const exact = {
      ...empty,
      profiles: { ...empty.profiles, [opaque]: { profile: "fixture-unsupported", state: "retired", padding } },
    }
    expect(Buffer.byteLength(InterlinkNetworkCodec.canonical(exact))).toBe(InterlinkNetworkStore.MAX_REGISTRY_BYTES)
    publish(f, exact)
    const read = f.vault.read()
    if ("type" in read) throw new Error("Unexpected busy")
    expect(read.registry.generation).toBe("2")
    read.release()
    const large = {
      ...exact,
      generation: "3",
      profiles: {
        ...exact.profiles,
        [opaque]: { profile: "fixture-unsupported", state: "retired", padding: `${padding}p` },
      },
    }
    expect(() => f.vault.publish(f.leaseA, "2", large)).toThrow()
    const after = f.vault.read()
    if ("type" in after) throw new Error("Unexpected busy")
    expect(after.registry.generation).toBe("2")
    after.release()
  } finally {
    f.vault.close()
  }
})

test.skipIf(process.platform !== "linux")("a final-component symlink cannot be used as a private file", async () => {
  await using root = await tmpdir("peer-no-follow-")
  const io = await backend()
  const directory = join(root.path, "private")
  io.directory(directory, true)
  const release = io.lock(join(directory, "registry.lock"))
  if (!release) throw new Error("Unexpected busy")
  try {
    const file = join(directory, "fixture.bin"),
      alias = join(directory, "symbolic.bin")
    io.write(file, new Uint8Array([1]), true)
    await symlink(file, alias)
    expect(() => io.read(alias, 1)).toThrow()
    expect([...io.read(file, 1)]).toEqual([1])
  } finally {
    release()
    io.close()
  }
})
