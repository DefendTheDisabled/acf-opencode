// CP-ocp-115: the present-but-dead row's registration fixtures, on disposable folders. Each effect is exclusive, each
// undo re-proves the folder and its own object, and anything else at a name is held untouched.
import { expect, test } from "bun:test"
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  makeVariant, objectAt, type PlantChange, plantFile, type Proof, undoVariant, unplantFile, type Variant, type VariantChange,
  variantBytes,
} from "./registration-fixture"

const windows = process.platform === "win32"
const bytes = Buffer.from(JSON.stringify({ url: "http://127.0.0.1:9", pid: 4242, id: "fixture", password: "secret" }))

async function scratch<T>(use: (folder: string, root: string) => Promise<T>) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "cp115-registration-")))
  const folder = path.join(root, "state")
  await mkdir(folder)
  try {
    return await use(folder, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const proof = async (at: string) => {
  const found = await objectAt(at)
  if (!found || !("dev" in found)) throw new Error("no proof")
  return found as Proof
}

async function variantChange(folder: string, variant: Variant): Promise<VariantChange> {
  const at = path.join(folder, "service-local.json")
  await writeFile(at, bytes)
  return { folder, name: "service-local.json", stash: path.join(folder, "stash.json"), parent: await proof(folder),
    original: await proof(at), variant, stage: "planned" }
}

test("each variant stands in the original's place and the same original object comes back", async () => {
  for (const variant of ["bom", "padded", "folder"] as const)
    await scratch(async (folder) => {
      const change = await variantChange(folder, variant)
      const at = path.join(folder, change.name)
      await makeVariant(change)
      expect(change.stage).toBe("made")
      expect((await objectAt(change.stash))).toMatchObject({ kind: "file", dev: change.original.dev, ino: change.original.ino })
      if (variant === "folder") expect((await objectAt(at))?.kind).toBe("directory")
      else expect((await readFile(at)).equals(variantBytes(variant, bytes))).toBe(true)
      await undoVariant(change)
      expect(change.stage).toBe("planned")
      expect(await objectAt(change.stash)).toBeUndefined()
      expect(await objectAt(at)).toMatchObject({ kind: "file", dev: change.original.dev, ino: change.original.ino })
      expect((await readFile(at)).equals(bytes)).toBe(true)
    })
})

test("a variant is made only over the proved original, and never over an occupied stash", async () => {
  await scratch(async (folder) => {
    const change = await variantChange(folder, "bom")
    await writeFile(change.stash, "occupied")
    await expect(makeVariant(change)).rejects.toThrow("stash name is not free")
    expect((await readFile(change.stash, "utf8"))).toBe("occupied")
    expect(change.stage).toBe("planned")
  })
  await scratch(async (folder) => {
    const change = await variantChange(folder, "bom")
    const at = path.join(folder, change.name)
    // Another object with the same bytes at the name is not the original.
    await unlink(at)
    await writeFile(at, bytes)
    await expect(makeVariant(change)).rejects.toThrow("no longer holds the proved original")
  })
})

test("an undo holds another object at the name, a hard link to a file elsewhere included, and leaves it untouched", async () => {
  await scratch(async (folder, root) => {
    const change = await variantChange(folder, "bom")
    const at = path.join(folder, change.name)
    await makeVariant(change)
    // The variant replaced by a hard link to a sentinel outside the folder: same name, another object.
    const sentinel = path.join(root, "sentinel.json")
    await writeFile(sentinel, "sentinel")
    await unlink(at)
    await link(sentinel, at)
    await expect(undoVariant(change)).rejects.toThrow("did not make; held")
    expect(await readFile(sentinel, "utf8")).toBe("sentinel")
    expect(await objectAt(change.stash)).toMatchObject({ dev: change.original.dev, ino: change.original.ino })
    // Once the stranger is gone from the name, the same undo returns the original from the stash.
    await unlink(at)
    await undoVariant(change)
    expect(await objectAt(at)).toMatchObject({ dev: change.original.dev, ino: change.original.ino })
    expect(await readFile(sentinel, "utf8")).toBe("sentinel")
  })
})

test("an undo refuses a folder that is no longer the proved one, an alias of a copy included", async () => {
  await scratch(async (folder, root) => {
    const change = await variantChange(folder, "padded")
    await makeVariant(change)
    // The folder moved aside and a link to a copy of it put at its name: the names resolve, the folder object differs.
    const moved = path.join(root, "moved")
    await rename(folder, moved)
    const copy = path.join(root, "copy")
    await mkdir(copy)
    await writeFile(path.join(copy, change.name), "copy")
    await symlink(copy, folder, windows ? "junction" : "dir")
    await expect(undoVariant(change)).rejects.toThrow("no longer the plain folder object")
    expect(await readFile(path.join(copy, change.name), "utf8")).toBe("copy")
    // Put back, the same undo completes.
    await (windows ? rmdir(folder) : unlink(folder))
    await rename(moved, folder)
    await undoVariant(change)
    expect(await objectAt(path.join(folder, change.name))).toMatchObject({ dev: change.original.dev, ino: change.original.ino })
  })
})

test("every effect refuses a folder reached through a moved ancestor's link, though the leaf is the very folder", async () => {
  await scratch(async (_, root) => {
    // The folder one level down, so an ancestor can be moved and a link put at its name: the leaf object is unchanged.
    const home = path.join(root, "home")
    const folder = path.join(home, "state")
    await mkdir(folder, { recursive: true })
    const change = await variantChange(folder, "bom")
    const plant = await plantChange(folder)
    const moved = path.join(root, "home-moved")
    await rename(home, moved)
    await symlink(moved, home, windows ? "junction" : "dir")
    expect(await objectAt(folder)).toMatchObject({ dev: change.parent.dev, ino: change.parent.ino })
    await expect(makeVariant(change)).rejects.toThrow("by a plain path")
    await expect(plantFile(plant, bytes)).rejects.toThrow("by a plain path")
    expect(await objectAt(path.join(moved, "state", "stash.json"))).toBeUndefined()
    expect(await objectAt(path.join(moved, "state", plant.name))).toBeUndefined()
    // Put back, the same effects proceed and undo.
    await (windows ? rmdir(home) : unlink(home))
    await rename(moved, home)
    await makeVariant(change)
    await undoVariant(change)
    expect(await objectAt(path.join(folder, change.name))).toMatchObject({ dev: change.original.dev, ino: change.original.ino })
  })
})

test("a failure between removing the variant and returning the original resumes from the stash", async () => {
  await scratch(async (folder) => {
    const change = await variantChange(folder, "folder")
    const at = path.join(folder, change.name)
    await makeVariant(change)
    await expect(undoVariant(change, { at: (step) => { if (step === "before-return") throw new Error("injected") } }))
      .rejects.toThrow("injected")
    expect(await objectAt(at)).toBeUndefined()
    expect(await objectAt(change.stash)).toMatchObject({ dev: change.original.dev, ino: change.original.ino })
    await undoVariant(change)
    expect(await objectAt(at)).toMatchObject({ dev: change.original.dev, ino: change.original.ino })
    expect(await objectAt(change.stash)).toBeUndefined()
  })
  await scratch(async (folder) => {
    // A failure after stashing, before the variant exists: the undo returns the original from the stash.
    const change = await variantChange(folder, "bom")
    await expect(makeVariant(change, { at: (step) => { if (step === "before-variant") throw new Error("injected") } }))
      .rejects.toThrow("injected")
    expect(change.stage).toBe("stashed")
    await undoVariant(change)
    expect(await objectAt(path.join(folder, change.name))).toMatchObject({ dev: change.original.dev, ino: change.original.ino })
  })
})

const plantChange = async (folder: string): Promise<PlantChange> =>
  ({ folder, name: "service-FixtureOther.json", parent: await proof(folder) })

test("a plant owns only what its exclusive create made; a collision leaves the existing file and nothing to undo", async () => {
  await scratch(async (folder) => {
    const change = await plantChange(folder)
    const at = path.join(folder, change.name)
    await writeFile(at, "theirs")
    await expect(plantFile(change, bytes)).rejects.toThrow()
    expect(change.object).toBeUndefined()
    await unplantFile(change)
    expect(await readFile(at, "utf8")).toBe("theirs")
  })
  await scratch(async (folder) => {
    const change = await plantChange(folder)
    const at = path.join(folder, change.name)
    await plantFile(change, bytes)
    expect((await readFile(at)).equals(bytes)).toBe(true)
    await unplantFile(change)
    expect(await objectAt(at)).toBeUndefined()
  })
})

test("an unplant holds a replacement, and a failed removal leaves the file owned for the next attempt", async () => {
  await scratch(async (folder) => {
    const change = await plantChange(folder)
    const at = path.join(folder, change.name)
    await plantFile(change, bytes)
    await unlink(at)
    await writeFile(at, "theirs")
    await expect(unplantFile(change)).rejects.toThrow("did not make; held")
    expect(await readFile(at, "utf8")).toBe("theirs")
  })
  await scratch(async (folder) => {
    const change = await plantChange(folder)
    const at = path.join(folder, change.name)
    await plantFile(change, bytes)
    await expect(unplantFile(change, { at: (step) => { if (step === "before-remove") throw new Error("injected") } }))
      .rejects.toThrow("injected")
    expect(change.object).toBeDefined()
    expect(await objectAt(at)).toMatchObject({ kind: "file" })
    await unplantFile(change)
    expect(await objectAt(at)).toBeUndefined()
  })
  await scratch(async (folder) => {
    // Created, but its proof failed: never removed blindly, held for the report.
    const change = await plantChange(folder)
    const at = path.join(folder, change.name)
    await expect(plantFile(change, bytes, { at: (step) => { if (step === "before-proof") throw new Error("injected") } }))
      .rejects.toThrow("injected")
    expect(change.created).toBe(true)
    expect(change.object).toBeUndefined()
    await expect(unplantFile(change)).rejects.toThrow("created but never proved; held")
    expect(await objectAt(at)).toMatchObject({ kind: "file" })
  })
})

test("an entry's kind is read without following it: a link is other, a missing name is absent", async () => {
  await scratch(async (folder, root) => {
    expect(await objectAt(path.join(folder, "missing.json"))).toBeUndefined()
    const target = path.join(root, "target")
    await mkdir(target)
    await symlink(target, path.join(folder, "service-local.json"), windows ? "junction" : "dir")
    expect(await objectAt(path.join(folder, "service-local.json"))).toEqual({ kind: "other" })
  })
})
