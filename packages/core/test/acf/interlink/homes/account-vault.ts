// CP-ocp-115: the ordinary custody smoke releases its own account-folder fixture vault at the end of its run. Agents
// do not reach the account's ACF folder with their own tools, so this program, which created the vault through N's
// helper, also removes it, and its record is the evidence. Importing this module creates nothing.
import type { BigIntStats } from "node:fs"
import { lstat, readdir, rmdir, unlink } from "node:fs/promises"
import path from "node:path"

type Planned = { readonly path: string; readonly directory: boolean; readonly dev: bigint; readonly ino: bigint; readonly nlink: bigint }

export type ReleasePlan = {
  readonly parent: string
  readonly vault: string
  readonly problems: readonly string[]
  readonly planned: readonly Planned[]
  /** Whether `vault-fixtures` held this run's vault when the plan read it; unknown when the plan stopped earlier. */
  readonly vaultPresent?: boolean
  /** The other names in `vault-fixtures` when the plan read it (other runs' vaults): listed, never read through or touched. */
  readonly others?: readonly string[]
}

export type Release = {
  readonly outcome: "removed" | "partial" | "kept"
  readonly reason?: string
  readonly problems: readonly string[]
  readonly vaultPresent?: boolean
  readonly planned: readonly string[]
  readonly removed: readonly string[]
  /** How many names `vault-fixtures` holds afterwards, and which: a fact recorded, not a condition of `removed`. */
  readonly fixturesLeft?: number
  readonly othersLeft?: readonly string[]
  readonly error?: string
}

const stat = (item: string) => lstat(item, { bigint: true }).catch((error: NodeJS.ErrnoException) =>
  error?.code === "ENOENT" ? undefined : Promise.reject(error))
const plainFolder = (info: BigIntStats | undefined) => info !== undefined && info.isDirectory() && !info.isSymbolicLink()
const pattern: Readonly<Record<string, RegExp>> = { keys: /^[A-Za-z0-9_-]+\.pk8$/, leases: /^[A-Za-z0-9_-]+\.(lock|json)$/ }

/**
 * The preflight, before any effect. ACF, then ACF\interlink, then vault-fixtures (`parent`) must each be a plain folder,
 * each proved before anything is read through it; nothing beside them is listed (ACF\interlink also holds the account's
 * real vault and the instance client's folder). vault-fixtures must hold this run's vault, a plain folder in N's layout:
 * registry.json and registry.lock, keys\ with at least one .pk8 and leases\ with at least one .lock, nothing else, every
 * object plain and every file with one name. Other names in vault-fixtures (another run's kept vault) are listed by name
 * only, never read through and never touched: no release removes anything but its own run's vault, and none removes
 * vault-fixtures itself. The plan lists each object by identity, files before the folder holding them and the vault
 * last. Stops at the first unsafe folder.
 */
export async function planAccountVaultRelease(parent: string, vault: string): Promise<ReleasePlan> {
  const problems: string[] = []
  const planned: Planned[] = []
  let others: readonly string[] | undefined
  const done = (vaultPresent?: boolean): ReleasePlan => ({ parent, vault, problems, planned,
    ...(vaultPresent === undefined ? {} : { vaultPresent }), ...(others === undefined ? {} : { others }) })
  const interlink = path.dirname(parent)
  for (const [name, folder] of [["ACF", path.dirname(interlink)], ["interlink", interlink], ["vault-fixtures", parent]] as const) {
    if (!plainFolder(await stat(folder))) {
      problems.push(`${name} not a plain folder`)
      return done()
    }
  }
  // The ordinary custody smoke's runs, and the L-75 lease holder's (`lease-holder.ts` `holderRun`).
  if (path.dirname(vault) !== parent || !/^cp115-(?:win-smoke-ordinary-[0-9]{2}|lease-holder-[a-z0-9-]{1,40})$/.test(path.basename(vault))) {
    problems.push("not this run's vault name")
    return done()
  }
  const siblings = await readdir(parent)
  others = siblings.filter((name) => name !== path.basename(vault)).sort()
  if (!siblings.includes(path.basename(vault))) {
    problems.push("vault-fixtures does not hold this run's vault")
    return done(false)
  }
  const top = await stat(vault)
  if (!top || !plainFolder(top)) {
    problems.push("vault not a plain folder")
    return done(true)
  }
  const entry = (item: string, info: BigIntStats): Planned =>
    ({ path: item, directory: info.isDirectory(), dev: info.dev, ino: info.ino, nlink: info.nlink })
  const seen = new Map<string, number>()
  for (const name of (await readdir(vault)).sort()) {
    const item = path.join(vault, name)
    const info = await stat(item)
    if (!info || info.isSymbolicLink()) {
      problems.push(`link or reparse point: ${name}`)
      continue
    }
    const folder = name === "keys" || name === "leases"
    if (!["registry.json", "registry.lock", "keys", "leases"].includes(name) || info.isDirectory() !== folder || (!folder && !info.isFile())) {
      problems.push(`unexpected vault entry ${name}`)
      continue
    }
    seen.set(name, 0)
    if (!folder) {
      if (info.nlink !== 1n) problems.push(`second name: ${name}`)
      else planned.push(entry(item, info))
      continue
    }
    for (const leaf of (await readdir(item)).sort()) {
      const inner = path.join(item, leaf)
      const file = await stat(inner)
      if (!file || file.isSymbolicLink()) problems.push(`link or reparse point: ${name}\\${leaf}`)
      else if (!file.isFile() || !pattern[name]!.test(leaf)) problems.push(`unexpected entry ${name}\\${leaf}`)
      else if (file.nlink !== 1n) problems.push(`second name: ${name}\\${leaf}`)
      else {
        planned.push(entry(inner, file))
        if (name === "keys" || leaf.endsWith(".lock")) seen.set(name, (seen.get(name) ?? 0) + 1)
      }
    }
    planned.push(entry(item, info))
  }
  for (const name of ["registry.json", "registry.lock"]) if (!seen.has(name)) problems.push(`N layout incomplete: no ${name}`)
  for (const name of ["keys", "leases"]) if ((seen.get(name) ?? 0) < 1) problems.push(`N layout incomplete: no ${name} entries`)
  planned.push(entry(vault, top))
  return done(true)
}

/**
 * The effects, in the plan's order, only when the plan has no problem: each object is read again and must be the same
 * object (device, file ID, link count, kind, still no link) before it is removed; any change stops the release there.
 * `removed` needs the vault gone and vault-fixtures empty afterwards.
 */
export async function applyAccountVaultRelease(plan: ReleasePlan): Promise<Release> {
  const base = { problems: plan.problems, ...(plan.vaultPresent === undefined ? {} : { vaultPresent: plan.vaultPresent }),
    planned: plan.planned.map((item) => path.relative(plan.parent, item.path)) }
  if (plan.problems.length) return { ...base, outcome: "kept", reason: "preflight", removed: [] }
  const removed: string[] = []
  try {
    for (const item of plan.planned) {
      const now = await stat(item.path)
      if (!now || now.isSymbolicLink() || now.isDirectory() !== item.directory || now.dev !== item.dev || now.ino !== item.ino ||
        now.nlink !== item.nlink)
        throw new Error(`changed since the preflight: ${path.relative(plan.parent, item.path)}`)
      if (item.directory) await rmdir(item.path)
      else await unlink(item.path)
      removed.push(path.relative(plan.parent, item.path))
    }
    const left = (await readdir(plan.parent)).sort()
    return { ...base, outcome: !(await stat(plan.vault)) ? "removed" : "partial", removed, fixturesLeft: left.length, othersLeft: left }
  } catch (error) {
    return { ...base, outcome: removed.length ? "partial" : "kept", reason: "stopped", removed,
      error: error instanceof Error ? error.message : String(error) }
  }
}

export async function releaseAccountVault(parent: string, vault: string): Promise<Release> {
  return applyAccountVaultRelease(await planAccountVaultRelease(parent, vault))
}

export type ScoredRow = { readonly id: string; readonly result: string; readonly observation: string }

/**
 * The release gate: the published report passed as scored. Its provenance is stable, nothing was unresolved at
 * teardown, it holds each scheduled row exactly once and no other, and every row passed, except exactly the `missing`
 * row not run with a `MISSING: ` observation and the `notRun` row not run with a `NOT RUN: ` observation.
 */
export function passedAsScored(
  report: { readonly stable: boolean; readonly teardown: { readonly unresolved: number }; readonly result: readonly ScoredRow[] },
  scheduled: readonly string[], missing: string, notRun: string,
) {
  const expected = (row: ScoredRow) => row.result === "passed" ||
    (row.id === missing && row.result === "not-run" && row.observation.startsWith("MISSING: ")) ||
    (row.id === notRun && row.result === "not-run" && row.observation.startsWith("NOT RUN: "))
  return report.stable === true && report.teardown.unresolved === 0 && report.result.length === scheduled.length &&
    scheduled.every((id) => report.result.filter((row) => row.id === id).length === 1) && report.result.every(expected)
}
