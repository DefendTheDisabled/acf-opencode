// CP-ocp-115: H-CRASH-RECOVERY's present-but-dead row changes a crashed home's registration name on purpose (an
// unjudgeable variant in its place, another channel's registration beside it). These are the file mechanics, kept
// apart from `Homes` so their undo can be tested without a process: every created object is made exclusively (`wx`,
// `mkdir`), every undo re-proves the folder by a plain path and the exact object it made before it touches a name, and
// anything not as it was left is held and reported, never overwritten or deleted. The original registration is never
// rewritten: it is moved aside, as the same file object, and moved back. Those two renames check that their target name
// is free first; that is not an atomic no-replace against a concurrent writer, which the row's serial use excludes.
import { lstat, mkdir, open, rename, rmdir, unlink } from "node:fs/promises"
import path from "node:path"
import { canonical } from "./manifest"

export type Identity = { readonly dev: bigint; readonly ino: bigint }
export type Proof = Identity & { readonly kind: "file" | "directory" }

/** The object at a name, by `lstat`: absent only on ENOENT; a link, pipe or device is `other` and is never touched. */
export async function objectAt(at: string): Promise<Proof | { readonly kind: "other" } | undefined> {
  const info = await lstat(at, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (!info) return undefined
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) return { kind: "other" }
  return { dev: info.dev, ino: info.ino, kind: info.isFile() ? "file" : "directory" }
}

export const sameObject = (found: Awaited<ReturnType<typeof objectAt>>, proof: Proof | undefined): boolean =>
  found !== undefined && proof !== undefined && found.kind === proof.kind && "dev" in found && found.dev === proof.dev &&
  found.ino === proof.ino

/**
 * The folder a fixture name is in must be reached through no link at all, every component from the volume root plain
 * (`canonical`), and still be the very folder object it was proved as. A leaf identity alone would follow an ancestor
 * replaced by a link to where the folder was moved.
 */
export async function requireFolder(folder: string, proof: Proof) {
  const plain = await canonical(folder, "folder").then(() => true, () => false)
  if (!plain || proof.kind !== "directory" || !sameObject(await objectAt(folder), proof))
    throw new Error("The registration's folder is no longer the plain folder object it was proved as, by a plain path")
}

/** A test's injected failure at a named step of an undo or effect. */
export type Hooks = { readonly at?: (step: string) => Promise<void> | void }
const step = (hooks: Hooks | undefined, name: string) => hooks?.at?.(name)

export type Variant = "bom" | "padded" | "folder"
/**
 * One unjudgeable variant at a registration name, with its journal. `stage`: `planned` (nothing moved), `stashed` (the
 * original is at `stash`, the name empty), `made` (the variant object `object` is at the name). Kept current before and
 * after each effect, so an undo resumes from wherever an effect stopped.
 */
export type VariantChange = {
  readonly folder: string
  readonly name: string
  readonly stash: string
  readonly parent: Proof
  readonly original: Proof
  readonly variant: Variant
  stage: "planned" | "stashed" | "made"
  object?: Proof
}

/** The variant's bytes from the original's: a BOM before them, or 64 KiB of trailing spaces (still valid JSON). */
export function variantBytes(variant: Exclude<Variant, "folder">, original: Uint8Array) {
  return variant === "bom"
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), original])
    : Buffer.concat([original, Buffer.alloc(64 * 1024, 0x20)])
}

/** The original's bytes, read through a handle proved to be the original object (they hold the service's password). */
export async function readProved(file: string, proof: Proof) {
  const handle = await open(file, "r")
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.dev !== proof.dev || info.ino !== proof.ino) throw new Error("The file opened is not the proved original")
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

/**
 * Put `change.variant` at the name: the original moves aside to `change.stash` (one rename of the same object), then the
 * variant is made exclusively (`wx` or `mkdir`), so nothing at the name is ever overwritten. On any failure the caller
 * undoes from the stage reached.
 */
export async function makeVariant(change: VariantChange, hooks?: Hooks) {
  if (change.stage !== "planned") throw new Error("A variant is made once")
  const at = path.join(change.folder, change.name)
  await requireFolder(change.folder, change.parent)
  if (!sameObject(await objectAt(at), change.original)) throw new Error("The registration name no longer holds the proved original")
  if ((await objectAt(change.stash)) !== undefined) throw new Error("The stash name is not free")
  const bytes = change.variant === "folder" ? undefined : variantBytes(change.variant, await readProved(at, change.original))
  await step(hooks, "before-stash")
  await rename(at, change.stash)
  change.stage = "stashed"
  if (!sameObject(await objectAt(change.stash), change.original) || (await objectAt(at)) !== undefined)
    throw new Error("The original did not move aside as the same object")
  await step(hooks, "before-variant")
  if (bytes === undefined) {
    await mkdir(at)
    const made = await objectAt(at)
    if (made?.kind !== "directory" || !("dev" in made)) throw new Error("The variant folder was not made as a plain folder")
    change.object = made
  } else {
    const handle = await open(at, "wx", 0o600)
    try {
      const info = await handle.stat({ bigint: true })
      change.object = { dev: info.dev, ino: info.ino, kind: "file" }
      await handle.writeFile(bytes)
    } finally {
      await handle.close()
    }
  }
  change.stage = "made"
}

/**
 * Undo `change` exactly: the variant object it made goes (only that object), then the original object comes back from
 * the stash. Each step re-proves the folder and the object first; anything else at either name is held.
 */
export async function undoVariant(change: VariantChange, hooks?: Hooks) {
  const at = path.join(change.folder, change.name)
  await requireFolder(change.folder, change.parent)
  const found = await objectAt(at)
  if (found !== undefined && !sameObject(found, change.original)) {
    if (!change.object || !sameObject(found, change.object))
      throw new Error("The registration name holds an object this change did not make; held")
    await step(hooks, "before-remove")
    if (change.object.kind === "directory") await rmdir(at)
    else await unlink(at)
    change.object = undefined
  }
  if (sameObject(await objectAt(at), change.original)) {
    // Never moved, or already back.
    if ((await objectAt(change.stash)) !== undefined) throw new Error("The stash name holds an object while the original is back; held")
    change.stage = "planned"
    return
  }
  if ((await objectAt(at)) !== undefined) throw new Error("The registration name is not free for the original; held")
  if (!sameObject(await objectAt(change.stash), change.original)) throw new Error("The stash no longer holds the original; held")
  await step(hooks, "before-return")
  await rename(change.stash, at)
  if (!sameObject(await objectAt(at), change.original)) throw new Error("The original did not return as the same object; held")
  change.stage = "planned"
}

/**
 * Another channel's registration file this change created beside a crashed home's. `created`: its exclusive create
 * succeeded; `object`: what it created, proved by the handle. Created but not proved is held, never removed blindly.
 */
export type PlantChange = {
  readonly folder: string
  readonly name: string
  readonly parent: Proof
  created?: boolean
  object?: Proof
}

/** Create the file exclusively; only a successful create, proved by its handle, gives the undo anything to remove. */
export async function plantFile(change: PlantChange, bytes: Uint8Array, hooks?: Hooks) {
  if (change.created) throw new Error("A planted file is made once")
  await requireFolder(change.folder, change.parent)
  const handle = await open(path.join(change.folder, change.name), "wx", 0o600)
  change.created = true
  try {
    await step(hooks, "before-proof")
    const info = await handle.stat({ bigint: true })
    change.object = { dev: info.dev, ino: info.ino, kind: "file" }
    await step(hooks, "after-create")
    await handle.writeFile(bytes)
  } finally {
    await handle.close()
  }
}

/** Remove exactly the object `plantFile` created: absent is done; another object at the name is held. */
export async function unplantFile(change: PlantChange, hooks?: Hooks) {
  if (!change.created) return
  if (!change.object) throw new Error("The planted file was created but never proved; held")
  await requireFolder(change.folder, change.parent)
  const at = path.join(change.folder, change.name)
  const found = await objectAt(at)
  if (found !== undefined) {
    if (!sameObject(found, change.object)) throw new Error("The planted name holds an object this change did not make; held")
    await step(hooks, "before-remove")
    await unlink(at)
  }
  change.object = undefined
  change.created = false
}
