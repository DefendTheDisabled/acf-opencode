// CP-ocp-073. Portable lock election / atomic publication carried from v1 blob 2be2d17c (236–839).
// Intent-election/atomicity mechanisms retained; target-keyed namespace/schema/adapters adapted.
// No v1 lease, build, combined-instance or launch path is imported.
import { mkdirSync, realpathSync } from "node:fs"
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { ContractError, demand, record, sid, stable } from "./wire.ts"
import { validateWatchWindow } from "../watch-window.ts"
import { PowerShellPolicyError, WindowsPrivacyRefusal, createPrivateWindowsDirectory, requirePrivateWindowsDirectories, windowsProof } from "./windows.ts"
import { type LinuxHost, LinuxScratchRefusal, assertLinuxHost, linuxEpoch, linuxProcess, linuxRecordVerdict, missingScratchFolder,
  requireLinuxFoldersAbove, requireLocalLinuxPaths, requirePrivateLinuxRoot, validLinuxBootId, writerEpochVerdict } from "./linux.ts"

export const DRIVER = fileURLToPath(new URL("../oc-interlink-v2.ts", import.meta.url))
export const STATE_ROOT_ENV = "OPENCODE_INTERLINK_V2_STATE_ROOT"
export const SCRATCH_ROOT_ENV = "OPENCODE_INTERLINK_V2_SCRATCH_ROOT"
export const VIEWER_STATE_HOME_ENV = "OPENCODE_INTERLINK_V2_VIEWER_STATE_HOME"
export const VIEWER_ROOT_ENVS = [STATE_ROOT_ENV, SCRATCH_ROOT_ENV, VIEWER_STATE_HOME_ENV] as const
export type ViewerRootHints = Partial<Record<(typeof VIEWER_ROOT_ENVS)[number], string>>
// Projection only. Callers must first prove the current owned generation and its original registration.
export function viewerRootHints(controlRoot: string, scratchParent: string, registrationFile: string): ViewerRootHints {
  return { [STATE_ROOT_ENV]: controlRoot, [SCRATCH_ROOT_ENV]: scratchParent, [VIEWER_STATE_HOME_ENV]: dirname(dirname(registrationFile)) }
}
export const TEST_MODE_ENV = "OPENCODE_INTERLINK_V2_TEST_MODE"
export const TEST_ROOT_ENV = "OPENCODE_INTERLINK_V2_TEST_ROOT"
export const id = (prefix: string): string => `${prefix}_${randomUUID()}`
export const canonicalJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
export function pathWithin(parent: string, candidate: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate))
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
export function samePath(left: string, right: string): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}
// Use these for paths whose actual locations have been established. Windows' path.relative folds case.
export const exactPath = (left: string, right: string): boolean => resolve(left) === resolve(right)
export function exactWithin(parent: string, candidate: string): boolean {
  const root = resolve(parent), file = resolve(candidate)
  return file === root || file.startsWith(root.endsWith(sep) ? root : root + sep)
}
// Process probes carry the OS's spelling of existing executables/argv, not a new authority. Bind a different
// spelling to the same actual file, never to a different case twin. Unresolved differences are not identity.
export function sameNativePath(left: string, right: string): boolean {
  if (!isAbsolute(left) || !isAbsolute(right)) return false
  if (exactPath(left, right)) return true
  if (process.platform !== "win32" || !samePath(left, right)) return false
  try { return exactPath(realpathSync.native(left), realpathSync.native(right)) } catch { return false }
}
export function isLocalAbsolute(path: string): boolean {
  return isAbsolute(path) && !/[\u0000-\u001f]/.test(path) && (process.platform !== "win32" ||
    (/^[a-z]:[\\/]/i.test(path) && !/[:*?<>|\"]/.test(path.slice(2)) &&
      !path.slice(2).split(/[\\/]/).some((part) => /[ .]$/.test(part) && part !== "." && part !== "..")))
}
const isFolderPath = (path: string | undefined): path is string => !!path && isLocalAbsolute(path) && !samePath(path, parse(path).root)
const folderRequirement = "must be an absolute local folder, not a drive/filesystem root"
function fullRoot(path: string | undefined, name: string): string {
  demand(isFolderPath(path), `${name} ${folderRequirement}`)
  return resolve(path)
}
const SCRATCH_SETTINGS = `Set ${SCRATCH_ROOT_ENV} to a private scratch parent, or configure work_dir so the agent shell gets OPENCODE_WORK_DIR, then run scratch-parent.`
const NO_SCRATCH = `No scratch parent is configured. ${SCRATCH_SETTINGS} OpenCode looks in every folder above a test home for settings and skills, including Claude skills. A test home below those sources would read outside configuration.`
const workName = (work: string) => `OPENCODE_WORK_DIR ${JSON.stringify(work)}`
/** Only a failed scratch selection can make an implicit viewer unavailable without weakening other launch checks. */
export class ScratchParentUnavailable extends ContractError {}
type ScratchSelection = { parent: string; work?: string }
function scratchSelection(env: NodeJS.ProcessEnv, ignoreInvalidWork = false): ScratchSelection | undefined {
  if (env[SCRATCH_ROOT_ENV] !== undefined) return { parent: fullRoot(env[SCRATCH_ROOT_ENV], SCRATCH_ROOT_ENV) }
  const value = env.OPENCODE_WORK_DIR
  if (value === undefined) return undefined
  if (!isFolderPath(value)) {
    if (ignoreInvalidWork) return undefined // No selectable parent can overlap the control root.
    throw new ScratchParentUnavailable(`${workName(value)} ${folderRequirement}. ${SCRATCH_SETTINGS}`)
  }
  const work = resolve(value)
  return { parent: join(work, "interlink", "scratch"), work }
}
function selectedScratch(env: NodeJS.ProcessEnv): ScratchSelection {
  const selected = scratchSelection(env)
  if (!selected) throw new ScratchParentUnavailable(NO_SCRATCH)
  return selected
}
async function resolvedScratch(selected: ScratchSelection): Promise<ScratchSelection> {
  const work = selected.work
  if (work === undefined) return selected // Explicit overrides have always had strict no-redirect rules.
  const missing = () => new ScratchParentUnavailable(`${workName(work)} must name an existing local folder. ${SCRATCH_SETTINGS}`)
  // Only the work folder may be an alias. Bind its real directory before appending the private path components.
  const actual = await realpath(work).catch(() => { throw missing() })
  if (!isFolderPath(actual))
    throw new ScratchParentUnavailable(`${workName(work)} resolves to ${JSON.stringify(actual)}; it ${folderRequirement}. ${SCRATCH_SETTINGS}`)
  if (!(await lstat(actual).catch(() => undefined))?.isDirectory()) throw missing()
  return { parent: join(actual, "interlink", "scratch"), work: actual }
}
export async function scratchRoot(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return (await resolvedScratch(selectedScratch(env))).parent
}
export function stateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const base = process.platform === "win32" ? env.LOCALAPPDATA : join(homedir(), ".local", "state")
  const folder = process.platform === "win32" ? ["ACF", "Interlink", "v2", "control"] : ["acf", "interlink", "v2", "control"]
  const root = fullRoot(env[STATE_ROOT_ENV] ?? (base && isLocalAbsolute(base) ? join(base, ...folder) : undefined), STATE_ROOT_ENV)
  const parent = scratchSelection(env, true)?.parent
  demand(parent === undefined || (!exactWithin(parent, root) && !exactWithin(root, parent)), "Interlink control and scratch roots must not overlap")
  if (env[TEST_MODE_ENV] === "1") {
    const allowed = env[TEST_ROOT_ENV]
    demand(allowed && isLocalAbsolute(allowed) && env[STATE_ROOT_ENV] && env[SCRATCH_ROOT_ENV] && parent !== undefined,
      "TEST SAFETY: explicit test/control/scratch roots required")
    demand([root, parent].every((value) => pathWithin(allowed, value) && !samePath(allowed, value)),
      "TEST SAFETY: control and scratch roots must be inside the marked test root, never deployed")
  }
  return root
}
export async function linkedComponent(path: string): Promise<boolean> {
  for (let at = resolve(path); dirname(at) !== at; at = dirname(at)) {
    if ((await lstat(at)).isSymbolicLink()) return true
  }
  return false
}
/** Canonicalize an authority path without crossing a filesystem redirect. Do not guess the case of a missing leaf. */
export async function authorityPath(path: string): Promise<string> {
  const here = resolve(path)
  const canonical = () => realpath(here).catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return undefined
    throw new Error(`path cannot be inspected: ${here}`)
  })
  let actual = await canonical()
  if (actual === undefined) {
    const appeared = await lstat(here).catch((error: unknown) => {
      if (record(error)?.code === "ENOENT") return undefined
      throw error
    })
    if (appeared) {
      // The owned runner can create the DB parent between the two probes. A stat alone proves no canonical path.
      demand(appeared.isDirectory() || appeared.isFile(), `dangling or unresolved filesystem redirect: ${here}`)
      actual = await canonical()
      demand(actual !== undefined, `dangling or unresolved filesystem redirect: ${here}`)
    }
  }
  if (actual !== undefined) {
    demand(samePath(here, actual) && (exactPath(here, actual) || !await linkedComponent(here)),
      "state path resolves through a symlink/reparse redirect")
    return actual
  }
  demand(dirname(here) !== here, "state path has no inspectable ancestor")
  return join(await authorityPath(dirname(here)), basename(here))
}
export async function noRedirect(path: string): Promise<void> { await authorityPath(path) }
export async function sameAuthorityPath(left: string, right: string): Promise<boolean> {
  const actual = await authorityPath(left)
  return exactPath(left, right) || exactPath(actual, await authorityPath(right))
}
async function authorityRoots(env: NodeJS.ProcessEnv = process.env, required?: ScratchSelection): Promise<{ control: string; scratch?: string }> {
  const optional = required ? undefined : scratchSelection(env, true)
  const root = stateRoot(env)
  // A default that cannot name a real work folder and a nonredirected scratch parent cannot overlap control. It must
  // not block a control-only operation. Actual scratch use and all explicitly overridden parents still fail closed.
  const physical = required ? authorityPath(required.parent) : optional?.work !== undefined
    ? resolvedScratch(optional).then(({ parent }) => authorityPath(parent)).catch(() => undefined)
    : optional ? authorityPath(optional.parent) : undefined
  const [control, scratch] = await Promise.all([authorityPath(root), physical])
  demand(scratch === undefined || (!exactWithin(scratch, control) && !exactWithin(control, scratch)), "Interlink control and scratch roots must not overlap")
  return { control, scratch }
}
const OWNER = { schemaVersion: 1, owner: "oc-interlink-v2", purpose: "acf-source-interlink-control",
  retention: "Keep unresolved generations and viewer records until exact proof and authorized disposition." }
export async function assertTestPaths(values: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // An omitted/partial caller env cannot turn off this process's Layer-0 confinement.
  const checked = process.env[TEST_MODE_ENV] === "1" ? process.env : env
  if (checked[TEST_MODE_ENV] !== "1") return
  stateRoot(checked) // Pure resolver remains independently testable; I/O uses the actual test process's root.
  const root = checked[TEST_ROOT_ENV]!
  for (const value of values) demand(isLocalAbsolute(value) && pathWithin(root, value) && !samePath(root, value),
    "TEST SAFETY: every mutation/lock path must be below the explicit marked test root, never deployed/outside")
  // ALL operands are checked lexically before even inspecting the marker; unsafe negatives do no filesystem I/O.
  const actual = await authorityPath(root)
  const roots = await authorityRoots(checked)
  demand(roots.scratch, "TEST SAFETY: explicit scratch root required")
  for (const value of [roots.control, roots.scratch, ...await Promise.all(values.map(authorityPath))]) demand(exactWithin(actual, value) && !exactPath(actual, value),
    "TEST SAFETY: physical mutation/lock path must stay below the explicit marked test root")
  const markerPath = join(actual, "test-root-owner.json")
  await noRedirect(markerPath)
  const marker = await readFile(markerPath, "utf8").then((text) => record(JSON.parse(text))).catch(() => undefined)
  demand((marker?.owner || marker?.owner_session) && marker?.purpose && marker.retention,
    "TEST SAFETY: marked test-root ownership/purpose/retention required")
}
// Short-lived commands repeatedly check the same home before/after HTTP and ledger reads. Prove the fixed
// drive once in this process, not a PowerShell startup per request; canonical folder checks still run every time.
const fixedDrives = new Set<string>()
async function requireFixedDrive(folder: string): Promise<void> {
  const root = parse(folder).root
  if (fixedDrives.has(root.toLowerCase())) return
  demand(record(await windowsProof("drive", { root }))?.local === true, `folder must be on a fixed local drive: ${folder}`)
  fixedDrives.add(root.toLowerCase())
}
export async function requireStateRoot(root: string): Promise<void> {
  demand(isLocalAbsolute(root), "public control root must be an absolute local folder")
  await assertTestPaths([root])
  const actual = await authorityPath(root)
  demand(exactPath(actual, (await authorityRoots()).control), "public control root differs; use the recorded OPENCODE_INTERLINK_V2_STATE_ROOT")
  if (process.platform === "linux") await requirePrivateLinuxRoot(actual)
  const marker = join(actual, "test-root-owner.json")
  await noRedirect(marker)
  const found = await readFile(marker, "utf8").then((text) => JSON.parse(text)).catch(() => undefined)
  demand(stable(found) === stable(OWNER), "public Interlink control root marker missing or conflicts; no daily/foreign record is adopted")
}
export async function ensureStateRoot(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const selected = stateRoot(env) // Reject test/deployed confusion BEFORE filesystem I/O.
  await assertTestPaths([selected], env)
  const root = await authorityPath(selected)
  demand(exactPath(root, (await authorityRoots()).control), "public control root differs; use the recorded OPENCODE_INTERLINK_V2_STATE_ROOT")
  if (process.platform === "win32") await requireFixedDrive(root)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await noRedirect(root)
  if (process.platform === "linux") await requirePrivateLinuxRoot(root)
  const marker = join(root, "test-root-owner.json")
  await noRedirect(marker)
  if (!await lstat(marker).then(() => true, (error: unknown) => { if (record(error)?.code === "ENOENT") return false; throw error })) {
    demand((await readdir(root)).length === 0, "unmarked nonempty Interlink control root; owner must resolve it")
    await writeCompleteExclusive(marker, OWNER).catch(async (error: unknown) => {
      if (record(error)?.code !== "EEXIST") throw error
    })
  }
  await requireStateRoot(root)
  return root
}

export type ProcessMatch = "alive-match" | "alive-mismatch" | "dead" | "unknown"
export type ProcessProbe = (pid: number, expectedStartMs: number) => Promise<ProcessMatch>
export type Expectation = { expectedInstanceId: string | null; expectedGeneration: string | null;
  expectedTransitionVersion: number | null }
export type LockRecord = Expectation & { schemaVersion: 2; lockId: string; writerPid: number;
  writerProcessStartedAtMs: number; writerIdentityVerified: boolean; writerEpoch?: string; canonicalName: string; createdAt: string }
export type Lock = { key: string; directory: string; canonicalPath: string; intentPath: string; record: LockRecord }
export type LockOptions = { processProbe?: ProcessProbe; writerPid?: number; writerStartMs?: number;
  writerIdentityVerified?: boolean; attempts?: number; retryMs?: number; timeoutMs?: number;
  hooks?: { afterIntentPublished?: (record: LockRecord) => Promise<void>;
    afterCanonicalCreate?: (record: LockRecord) => Promise<void>; beforeRecoveryClaim?: (record: LockRecord) => Promise<void> } }
function paths(directory: string, key: string) {
  demand(/^[a-zA-Z0-9_-]+$/.test(key), "invalid mutation lock key")
  const root = resolve(directory)
  const lockName = `${key}.lock`
  return { directory: root, lockName, lockPath: join(root, lockName), intentPrefix: `${lockName}.intent.` }
}
function validateLockRecord(value: unknown, expectedCanonicalName?: string): LockRecord {
  const item = record(value)
  const bad = () => new Error("malformed lock metadata")
  if (!item || item.schemaVersion !== 2) throw bad()
  if (typeof item.lockId !== "string" || !item.lockId.startsWith("lock_")) throw bad()
  if (!Number.isInteger(item.writerPid) || (item.writerPid as number) < 1) throw bad()
  if (!Number.isFinite(item.writerProcessStartedAtMs) || (item.writerProcessStartedAtMs as number) <= 0) throw bad()
  if (typeof item.writerIdentityVerified !== "boolean") throw bad()
  if (item.writerEpoch !== undefined && typeof item.writerEpoch !== "string") throw bad()
  if (typeof item.canonicalName !== "string" || !/^[a-zA-Z0-9_-]+\.lock$/.test(item.canonicalName)) throw bad()
  if (expectedCanonicalName !== undefined && item.canonicalName !== expectedCanonicalName) throw bad()
  if (typeof item.createdAt !== "string") throw bad()
  if (!(item.expectedInstanceId === null || typeof item.expectedInstanceId === "string")) throw bad()
  if (!(item.expectedGeneration === null || typeof item.expectedGeneration === "string")) throw bad()
  if (!(item.expectedTransitionVersion === null || Number.isInteger(item.expectedTransitionVersion))) throw bad()
  return item as LockRecord
}
function intentName(value: LockRecord): string {
  return `${value.canonicalName}.intent.${value.writerPid}.${Math.trunc(value.writerProcessStartedAtMs)}.${value.lockId}.json`
}
async function writeCompleteExclusive(path: string, value: unknown): Promise<void> {
  const text = canonicalJson(value)
  const handle = await open(path, "wx") // Never unlink somebody else's EEXIST file.
  try {
    await handle.writeFile(text, "utf8")
    await handle.sync()
  } finally { await handle.close() }
  demand(await readFile(path, "utf8") === text, "exclusive publication readback mismatch")
}
async function unlinkIfPresent(path: string): Promise<void> {
  await unlink(path).catch((error: unknown) => {
    if (record(error)?.code !== "ENOENT") throw error
  })
}
export type ProcessEvidence = { present: false } | { present: true; stamp: number; identity?: Identity }
export async function sampleProcess(pid: number, shell?: string, signal?: AbortSignal, remaining?: () => number): Promise<ProcessEvidence> {
  if (process.platform === "linux") return linuxProcess(pid, signal)
  const value = record(await windowsProof("process", { pid }, shell, signal, remaining))
  if (value?.present === false) return { present: false }
  demand(value?.present === true && value.pid === pid && Number.isSafeInteger(value.processStartedAtMs) &&
    (value.processStartedAtMs as number) > 0, "Windows PID/birth evidence unavailable")
  const stamp = value.processStartedAtMs as number
  const identity = isLocalAbsolute(String(value.executable ?? "")) && typeof value.commandLine === "string" && value.commandLine &&
    Number.isSafeInteger(value.parentPid) && (value.parentPid as number) > 0 ?
    { pid, processStartedAtMs: stamp, executable: value.executable as string, commandLine: value.commandLine, parentPid: value.parentPid as number } : undefined
  return { present: true, stamp, ...(identity ? { identity } : {}) }
}
export async function processStart(pid: number): Promise<number | undefined> {
  const found = await sampleProcess(pid)
  return found.present ? found.stamp : undefined
}
export function processProbe(shell?: string): ProcessProbe {
  return async (pid, expectedStartMs) => {
    try {
      const found = await sampleProcess(pid, shell)
      return !found.present ? "dead" : found.stamp === expectedStartMs ? "alive-match" : "alive-mismatch"
    } catch (error) { if (error instanceof PowerShellPolicyError) throw error; return "unknown" }
  }
}
export const defaultProcessProbe: ProcessProbe = processProbe()
async function readLockBytes(path: string, expectedCanonicalName: string): Promise<{ bytes: string; record?: LockRecord }> {
  await noRedirect(path)
  const bytes = await readFile(path, "utf8")
  try { return { bytes, record: validateLockRecord(JSON.parse(bytes), expectedCanonicalName) } }
  catch { return { bytes } }
}
type IntentInventory = { artifacts: string[]; valid: Array<{ path: string; record: LockRecord }>; ambiguous: boolean }
async function inventoryIntentArtifacts(directory: string, prefix: string, canonicalName: string): Promise<IntentInventory> {
  const names = await readdir(directory)
  const artifacts = names.filter((name) => name.startsWith(prefix))
  const matches: Array<{ path: string; record: LockRecord }> = []
  const result = { ambiguous: false }
  for (const name of artifacts) {
    const path = join(directory, name)
    try {
      await noRedirect(path)
      const item = validateLockRecord(JSON.parse(await readFile(path, "utf8")), canonicalName)
      if (intentName(item) !== name) { result.ambiguous = true; continue }
      matches.push({ path, record: item })
    } catch { result.ambiguous = true }
  }
  return { artifacts, valid: matches, ambiguous: result.ambiguous || artifacts.length !== matches.length }
}
type RecoveryResult = "recovered" | "wait" | "ambiguous"
async function recoverStaleLockWithIntentClaim(location: ReturnType<typeof paths>,
  existing: { bytes: string; record?: LockRecord }, processProbe: ProcessProbe, recoveryId: string,
  beforeRecoveryClaim?: (record: LockRecord) => Promise<void>): Promise<RecoveryResult> {
  const inventory = await inventoryIntentArtifacts(location.directory, location.intentPrefix, location.lockName)
  if (inventory.ambiguous || inventory.valid.length !== 1 || inventory.artifacts.length !== 1) return "ambiguous"
  const candidate = inventory.valid[0]!
  if (existing.record && canonicalJson(candidate.record) !== canonicalJson(existing.record)) return "ambiguous"
  if (!candidate.record.writerIdentityVerified) return "ambiguous"
  let earlier = false
  if (process.platform === "linux") {
    try { earlier = writerEpochVerdict(candidate.record.writerEpoch) === "earlier-boot" } catch { return "ambiguous" }
    if (earlier) await requireLocalLinuxPaths([location.lockPath, candidate.path])
  } else if (candidate.record.writerEpoch !== undefined) return "ambiguous"
  const state = earlier ? "dead" : await processProbe(candidate.record.writerPid, candidate.record.writerProcessStartedAtMs)
  if (state === "alive-match" || state === "unknown") return "wait"
  if (state !== "dead" && state !== "alive-mismatch") return "ambiguous"
  await beforeRecoveryClaim?.(candidate.record)
  const claimedIntent = `${candidate.path}.recovering.${recoveryId}`
  try { await rename(candidate.path, claimedIntent) } catch (error) {
    if (record(error)?.code === "ENOENT" || record(error)?.code === "EEXIST") return "wait"
    throw error
  }
  // Only this election's winner can remove canonical. Retain ambiguous recovery artifacts.
  const again = await readFile(location.lockPath, "utf8").catch(() => undefined)
  if (again !== existing.bytes) return "ambiguous"
  try { await unlink(location.lockPath) } catch { return "ambiguous" }
  await unlinkIfPresent(claimedIntent)
  return "recovered"
}
export class LockConflict extends Error {}
let ownStarted: number | undefined
async function ownStart(): Promise<number | undefined> {
  ownStarted ??= await processStart(process.pid).catch((error: unknown) => { if (error instanceof PowerShellPolicyError) throw error; return undefined })
  return ownStarted // Cache only a positive own-process identity, never a failed/unverified sample.
}
export async function acquireLock(directory: string, key: string, expectation: Expectation,
  options: LockOptions = {}): Promise<Lock> {
  await assertTestPaths([directory])
  const seams = options.processProbe || options.writerPid || options.writerStartMs || options.hooks || options.writerIdentityVerified !== undefined
  demand(!seams || process.env[TEST_MODE_ENV] === "1", "injected lock probes/identity/hooks are test-only")
  const target = await authorityPath(directory)
  if (process.platform === "linux") await requireLocalLinuxPaths([target])
  await mkdir(target, { recursive: true })
  const location = paths(await authorityPath(target), key)
  const started = options.writerStartMs ?? await ownStart()
  const deadline = performance.now() + (options.timeoutMs ?? 5_000)
  const progress = { ambiguous: false }
  for (let attempt = 0; attempt < (options.attempts ?? 20) && performance.now() < deadline; attempt++) {
    const owner = validateLockRecord({ schemaVersion: 2, lockId: id("lock"), writerPid: options.writerPid ?? process.pid,
      writerProcessStartedAtMs: started ?? Math.trunc(Date.now() - process.uptime() * 1000),
      writerIdentityVerified: options.writerIdentityVerified ?? started !== undefined,
      ...(process.platform === "linux" ? { writerEpoch: linuxEpoch() } : {}),
      canonicalName: location.lockName, ...expectation, createdAt: new Date().toISOString() }, location.lockName)
    const ownIntentPath = join(location.directory, intentName(owner))
    const status = { published: false, canonical: false, removed: false }
    try {
      await writeCompleteExclusive(ownIntentPath, owner)
      status.published = true
      await options.hooks?.afterIntentPublished?.(owner)
      try {
        const file = await open(location.lockPath, "wx")
        status.canonical = true
        try {
          await options.hooks?.afterCanonicalCreate?.(owner)
          await file.writeFile(canonicalJson(owner), "utf8")
          await file.sync()
        } finally { await file.close() }
        const observed = await readLockBytes(location.lockPath, location.lockName)
        demand(observed.record && observed.bytes === canonicalJson(owner), "canonical lock write did not validate")
        if (performance.now() >= deadline) throw new LockConflict("lock acquisition deadline elapsed")
        return { key, directory: location.directory, canonicalPath: location.lockPath, intentPath: ownIntentPath, record: owner }
      } catch (error) { if (record(error)?.code !== "EEXIST") throw error }
      await unlinkIfPresent(ownIntentPath)
      status.published = false
      const existing = await readLockBytes(location.lockPath, location.lockName).catch(() => undefined)
      if (!existing) continue
      const recovered = await recoverStaleLockWithIntentClaim(location, existing, options.processProbe ?? defaultProcessProbe,
        owner.lockId, options.hooks?.beforeRecoveryClaim)
      if (recovered === "recovered") continue
      if (recovered === "ambiguous") progress.ambiguous = true
      await new Promise((done) => setTimeout(done, options.retryMs ?? 25))
    } catch (error) {
      if (status.canonical) {
        const observed = await readLockBytes(location.lockPath, location.lockName).catch(() => undefined)
        if (observed?.record && observed.bytes === canonicalJson(owner)) {
          await unlinkIfPresent(location.lockPath)
          status.removed = true
        }
      }
      if (status.published && (!status.canonical || status.removed)) await unlinkIfPresent(ownIntentPath)
      throw error
    }
  }
  if (progress.ambiguous) throw new Error("ambiguous lock; exact owner-intent/death proof unavailable; direct owner repair required")
  throw new LockConflict("matching lock writer remains live or cannot be proven stale")
}
const lockOperationTails = new Map<string, Promise<void>>()
async function serializeLockOperation<T>(handle: Lock, run: () => Promise<T>): Promise<T> {
  const key = `${resolve(handle.directory)}|${handle.key}|${handle.record.lockId}`
  const previous = lockOperationTails.get(key) ?? Promise.resolve()
  let finish!: () => void
  const gate = new Promise<void>((resolveGate) => { finish = resolveGate })
  const tail = previous.then(() => gate)
  lockOperationTails.set(key, tail)
  await previous
  try { return await run() } finally {
    finish()
    if (lockOperationTails.get(key) === tail) lockOperationTails.delete(key)
  }
}
export async function assertLock(handle: Lock): Promise<void> {
  await assertTestPaths([handle.directory, handle.canonicalPath, handle.intentPath])
  const location = paths(handle.directory, handle.key)
  demand(await sameAuthorityPath(handle.canonicalPath, location.lockPath) &&
    await sameAuthorityPath(handle.intentPath, join(location.directory, intentName(handle.record))), "lock handle paths changed")
  validateLockRecord(handle.record, location.lockName)
  await noRedirect(location.directory)
  demand(handle.record.writerPid === process.pid, "mutation from a different lock writer refused")
  const held = await readLockBytes(location.lockPath, location.lockName)
  demand(held.record && held.bytes === canonicalJson(handle.record), "exact mutation lock no longer held")
}
export async function releaseLock(handle: Lock): Promise<void> {
  await assertTestPaths([handle.directory, handle.canonicalPath, handle.intentPath])
  return serializeLockOperation(handle, async () => {
    await assertLock(handle)
    const releasing = `${handle.intentPath}.releasing.${id("release")}`
    await rename(handle.intentPath, releasing) // Release election: a delayed duplicate cannot unlink a successor.
    const again = await readLockBytes(handle.canonicalPath, handle.record.canonicalName).catch(() => undefined)
    demand(again?.record && again.bytes === canonicalJson(handle.record), "lock changed after release election; repair artifact retained")
    await unlink(handle.canonicalPath)
    await unlinkIfPresent(releasing)
  })
}
async function atomicRenameReplace(source: string, destination: string): Promise<void> {
  try { await rename(source, destination); return } catch (error) {
    if (process.platform !== "win32" || (record(error)?.code !== "EPERM" && record(error)?.code !== "EEXIST")) throw error
  }
  // Do not degrade to unlink+rename or an external process that can outlive the writer.
  const { dlopen, FFIType, ptr } = await import("bun:ffi")
  const sourceWide = Buffer.from(`${source}\0`, "utf16le")
  const destinationWide = Buffer.from(`${destination}\0`, "utf16le")
  const library = dlopen("kernel32.dll", {
    MoveFileExW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.bool },
    GetLastError: { args: [], returns: FFIType.u32 },
  })
  try {
    const ok = library.symbols.MoveFileExW(ptr(sourceWide), ptr(destinationWide), 0x1 | 0x8)
    if (!ok) throw new Error(`MoveFileExW failed with Win32 error ${library.symbols.GetLastError()}`)
  } finally { library.close() }
}
export async function atomicJson(lock: Lock, destination: string, value: unknown,
  validate: (value: unknown) => unknown): Promise<void> {
  await assertTestPaths([lock.directory, lock.canonicalPath, lock.intentPath, destination])
  return serializeLockOperation(lock, async () => {
    await assertLock(lock)
    destination = await authorityPath(destination)
    demand(exactPath(dirname(destination), await authorityPath(lock.directory)), "publication must be in the exact lock directory")
    const tempPath = join(lock.directory, `${basename(destination)}.write.${process.pid}.${id("tmp")}.json`)
    const text = canonicalJson(value)
    const status = { removeTemp: true }
    try {
      await writeCompleteExclusive(tempPath, value)
      const observed = await readFile(tempPath, "utf8")
      demand(observed === text, "publication temp verification mismatch")
      validate(JSON.parse(observed))
      await assertLock(lock)
      await noRedirect(destination)
      try { await atomicRenameReplace(tempPath, destination) } catch (error) {
        const published = await readFile(destination, "utf8").catch(() => undefined)
        const source = await readFile(tempPath, "utf8").catch(() => undefined)
        if (published === text) { validate(JSON.parse(published)); return }
        if (source !== text) { status.removeTemp = false; throw new Error("ambiguous atomic publication; temp retained") }
        throw error
      }
      const published = await readFile(destination, "utf8")
      demand(published === text, "atomic publication readback mismatch")
      validate(JSON.parse(published))
    } finally { if (status.removeTemp) await unlinkIfPresent(tempPath) }
  })
}
export async function withLock<T>(directory: string, expectation: Expectation, run: (lock: Lock) => Promise<T>, key = "target"): Promise<T> {
  const lock = await acquireLock(directory, key, expectation)
  try { return await run(lock) } finally { await releaseLock(lock) }
}

// C3 home authority: generations and viewer marks. Work is not recorded here; the home's own rows are its record.
export type Stamp = { pid: number; processStartedAtMs: number }
export type Identity = Stamp & { executable: string; commandLine: string; parentPid?: number }
type WorkingSource = { state: "dirty" | "no-git"; digest: string; partial?: true; reason?: "git-deadline" | "candidate-byte-limit" }
export type Build = { packageDir: string; entry: string; preload: string; commit: string | null; source?: WorkingSource }
// Previously shipped records have a commit and no source field because their runtime only admitted clean Git trees.
export const sourceReceipt = (build: Build) => build.source ?? { state: "clean" as const }
export const GIT_PROFILE_PATHS = { home: "HOME", xdgConfig: "XDG_CONFIG_HOME", userProfile: "USERPROFILE", homeDrive: "HOMEDRIVE", homePath: "HOMEPATH" } as const
type GitProfilePaths = Partial<Record<keyof typeof GIT_PROFILE_PATHS, string>>
export type LaunchDescription = { version: 1; driver: string; bun: string; bunVersion: string; git?: string; powershell: string;
  path: string; scratchRoot: string; gitConfig?: GitProfilePaths; ripgrepMissing?: true; linux?: LinuxHost }
export const checkoutRoot = (build: Build) => resolve(build.packageDir, "..", "..")
export function validateLaunch(value: unknown): LaunchDescription {
  const launch = record(value)
  demand(launch?.version === 1 && ["driver", "bun", "scratchRoot"].every((key) => typeof launch[key] === "string" && isLocalAbsolute(launch[key] as string)) &&
    (launch.git === undefined || (typeof launch.git === "string" && isLocalAbsolute(launch.git))) &&
    typeof launch.bunVersion === "string" && /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i.test(launch.bunVersion) && typeof launch.path === "string" &&
    launch.path.split(process.platform === "win32" ? ";" : ":").every(isLocalAbsolute) &&
    (launch.ripgrepMissing === undefined || launch.ripgrepMissing === true) &&
    Object.keys(launch).every((key) => ["version", "driver", "bun", "bunVersion", "git", "powershell", "path", "scratchRoot", "gitConfig", "ripgrepMissing", "linux"].includes(key)),
    "missing/malformed public launch description; no daily or foreign record adoption")
  const git = record(launch.gitConfig)
  demand(launch.gitConfig === undefined || (git && Object.entries(git).every(([key, value]) =>
    Object.hasOwn(GIT_PROFILE_PATHS, key) && typeof value === "string" && !/[\u0000-\u001f]/.test(value) &&
    (value === "" || isAbsolute(value) || (key === "homeDrive" && /^[a-z]:$/i.test(value))))), "recorded Git config paths are malformed")
  const linux = record(launch.linux)
  demand((process.platform === "win32" && typeof launch.powershell === "string" && isLocalAbsolute(launch.powershell) && launch.linux === undefined) ||
    (process.platform === "linux" && launch.powershell === "" && linux && typeof linux.ss === "string" && isLocalAbsolute(linux.ss) &&
      validLinuxBootId(linux.bootId) && typeof linux.pidNamespace === "string" &&
      typeof linux.netNamespace === "string" && /^pid:\[\d+\]$/.test(linux.pidNamespace) && /^net:\[\d+\]$/.test(linux.netNamespace) &&
      Number.isSafeInteger(linux.uid) && (linux.uid as number) >= 0 && Object.keys(linux).length === 5), "public launch platform/namespace differs")
  return launch as LaunchDescription
}
export const earlierLinuxLaunch = (launch: LaunchDescription): boolean => !!launch.linux && linuxRecordVerdict(launch.linux) === "earlier-boot"
export const EARLIER_LINUX_SERVICE = "This owned service ran before the Linux kernel restarted; serve the same home to collect its results, or recover-instance to settle its records without starting it."
export async function assertCreatingDriver(launch: LaunchDescription, history = false): Promise<void> {
  validateLaunch(launch)
  demand(exactPath(realpathSync.native(DRIVER), await authorityPath(launch.driver)), `record belongs to its creating driver: ${launch.driver}; use that exact checkout`)
  const selection = scratchSelection(process.env)
  const selected = selection && (await resolvedScratch(selection)).parent
  demand(selected !== undefined && await sameAuthorityPath(selected, launch.scratchRoot), `record's scratch parent differs: set ${SCRATCH_ROOT_ENV} to ${launch.scratchRoot}`)
  if (launch.linux && !(history && earlierLinuxLaunch(launch))) assertLinuxHost(launch.linux)
}
const driverIn = (root: string) => join(root, "acf", "skills", "sub-instance-interlink", "oc-interlink-v2.ts")
const dependencyRoots = (root: string) => [join(root, "node_modules"), join(root, "packages", "tui", "node_modules")]
function validateSourceBinding(build: Build, launch: LaunchDescription): void {
  // Shape only; actual record locations are bound by readHome and launch preflight.
  demand(samePath(driverIn(checkoutRoot(build)), launch.driver) && samePath(join(build.packageDir, "src", "index.ts"), build.entry) &&
    dependencyRoots(checkoutRoot(build)).some((root) => pathWithin(root, build.preload)), "recorded build and creating driver/checkout differ")
}
async function assertRecordSource(build: Build, launch: LaunchDescription): Promise<void> {
  const root = checkoutRoot(build), paths = dependencyRoots(root), entry = join(build.packageDir, "src", "index.ts")
  if (exactPath(driverIn(root), launch.driver) && exactPath(entry, build.entry) && paths.some((base) => exactWithin(base, build.preload))) return
  // Old records may spell otherwise identical Windows paths differently. Resolve before treating them as equivalent.
  const actual = await authorityPath(build.preload)
  demand(await sameAuthorityPath(driverIn(root), launch.driver) && await sameAuthorityPath(entry, build.entry) &&
    (await Promise.all(paths.map(authorityPath))).some((base) => exactWithin(base, actual)), "recorded build and creating driver/checkout differ")
}
function validBuild(value: unknown): value is Build {
  const build = record(value), source = record(build?.source)
  if (!build || !["packageDir", "entry", "preload"].every((key) => typeof build[key] === "string" && isAbsolute(build[key] as string)) ||
      Object.keys(build).some((key) => !["packageDir", "entry", "preload", "commit", "source"].includes(key))) return false
  const hasCommit = typeof build.commit === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(build.commit)
  if (build.source === undefined) return hasCommit
  return !!source && Object.keys(source).every((key) => ["state", "digest", "partial", "reason"].includes(key)) &&
    ((source.state === "no-git" && build.commit === null) || (source.state === "dirty" && (hasCommit || build.commit === null))) &&
    (source.digest === "unavailable" ? source.state === "dirty" && source.reason === "git-deadline" && source.partial === undefined :
      typeof source.digest === "string" && /^[0-9a-f]{64}$/.test(source.digest) &&
      (source.partial === true ? source.reason === "candidate-byte-limit" : source.partial === undefined && source.reason === undefined))
}
export const PORT_TAKEN_BEFORE_LAUNCH = "port-taken-before-launch"
export type ServerLease = { instanceId: string; generation: string; creator: string; port: number; build: Build; launch: LaunchDescription; controlRoot: string; spawnOperation: string;
  state: "reserved" | "starting" | "listening" | "stopping" | "released"; nativeID: string | null;
  allocator: Stamp; spawnIntent: boolean; childSpawnIntent: boolean; runnerPid?: number; runner?: Identity; childPid?: number; child?: Identity;
  handed: boolean; ptyShutdownUnconfirmed: boolean; deathProven?: boolean; childExitProven?: boolean; startFailure?: typeof PORT_TAKEN_BEFORE_LAUNCH; createdAt: string }
// C4 watch descriptor: source-bound target/session/build only; no environment, credential, account or prompt.
export type WatchDescriptor = { targetKey: string; registrationFile: string; instanceId: string; url: string; sessionId: string;
  directory: string; build: Build; launch: LaunchDescription; controlRoot: string; createdAtMs: number; testRoot?: string; workDir?: string }
export type ClientMark = { dependencyId: string; originGeneration: string; state: "pending" | "active" | "lifecycle-ambiguous" | "released";
  runner?: Identity; child?: Identity; childPid?: number; watch?: WatchDescriptor; window?: import("../watch-window.ts").WatchWindow }
const WATCH_KEYS = ["targetKey", "registrationFile", "instanceId", "url", "sessionId", "directory", "build", "launch", "controlRoot", "createdAtMs", "testRoot", "workDir"]
// The public namespace has no pre-launch-description viewer history; optional workDir still carries R path semantics.
export function validateClientMark(value: unknown): ClientMark {
  const mark = record(value)
  demand(mark && typeof mark.dependencyId === "string" && mark.dependencyId.startsWith("dep_") && typeof mark.originGeneration === "string" &&
    ["pending", "active", "lifecycle-ambiguous", "released"].includes(String(mark.state)), "invalid client mark")
  for (const key of ["runner", "child"]) if (mark[key] !== undefined) validateStamp(mark[key], true)
  demand(mark.childPid === undefined || (Number.isSafeInteger(mark.childPid) && (mark.childPid as number) > 0 &&
    (mark.child === undefined || record(mark.child)!.pid === mark.childPid)), "invalid/conflicting native client PID")
  demand(mark.state !== "active" || (mark.runner && mark.child), "active client lacks acknowledgment")
  const watch = record(mark.watch)
  const build = record(watch?.build)
  demand(watch && /^[a-f0-9]{64}$/.test(String(watch.targetKey)) && sid(watch.sessionId) &&
    ["registrationFile", "directory", "controlRoot"].every((key) => typeof watch[key] === "string" && isAbsolute(watch[key] as string)) &&
    typeof watch.instanceId === "string" && typeof watch.url === "string" && Number.isSafeInteger(watch.createdAtMs) && (watch.createdAtMs as number) > 0 &&
    validBuild(build) &&
    (watch.testRoot === undefined || (typeof watch.testRoot === "string" && isAbsolute(watch.testRoot))) &&
    (watch.workDir === undefined || (typeof watch.workDir === "string" && isAbsolute(watch.workDir) &&
      watch.workDir === resolve(watch.workDir))) &&
    Object.keys(watch).every((key) => WATCH_KEYS.includes(key)), "client has no source-bound watch descriptor")
  demand(!validateLaunch(watch.launch).linux, "tracked viewer records require the creating Windows driver")
  validateSourceBinding(build, watch.launch as LaunchDescription)
  if (mark.window !== undefined) { demand(mark.watch, "window requires source-bound watch"); validateWatchWindow(mark.window, mark.dependencyId as string) }
  demand(Object.keys(mark).every((key) => ["dependencyId", "originGeneration", "state", "runner", "child", "childPid", "watch", "window"].includes(key)), "unexpected client field")
  return mark as ClientMark
}
export type HomeState = { schemaVersion: 2; home: string; database: string; revision: number; current?: string;
  generations: ServerLease[]; clients: ClientMark[] }
export const homeDirectory = (home: string): string => join(home, "interlink-v2")
export const nativeFile = (home: string): string => join(home, "state", "opencode", "service-local.json")
export const scratchPort = (port: number): boolean => Number.isInteger(port) && port >= 28920 && port <= 28959
export function validateStamp(value: unknown, full = false): asserts value is Stamp {
  const item = record(value)
  demand(item && Number.isSafeInteger(item.pid) && (item.pid as number) > 0 &&
    Number.isSafeInteger(item.processStartedAtMs) && (item.processStartedAtMs as number) > 0, "invalid recorded PID/start")
  if (full) demand(typeof item.executable === "string" && isAbsolute(item.executable) && typeof item.commandLine === "string" &&
    item.commandLine && Number.isSafeInteger(item.parentPid) && (item.parentPid as number) > 0, "invalid recorded process/lineage")
  demand(Object.keys(item).every((key) => (full ? ["pid", "processStartedAtMs", "executable", "commandLine", "parentPid"] :
    ["pid", "processStartedAtMs"]).includes(key)), "unexpected process identity field")
}
export function validateHomeState(value: unknown): HomeState {
  const item = record(value)
  demand(item && item.schemaVersion === 2 && typeof item.home === "string" && isAbsolute(item.home) &&
    typeof item.database === "string" && isAbsolute(item.database) && pathWithin(item.home, item.database) &&
    Number.isSafeInteger(item.revision) && (item.revision as number) >= 0 && Array.isArray(item.generations) &&
    Array.isArray(item.clients), "malformed home authority")
  // CP-ocp-088: the never-written `holds` list is retired. An old empty list stays readable (and is kept as written);
  // a non-empty one is reported, never dropped.
  demand(item.holds === undefined || (Array.isArray(item.holds) && item.holds.length === 0),
    "this home's record has a non-empty legacy holds list, which Interlink no longer uses: inspect and clear it by hand")
  const generations = new Set<string>()
  for (const raw of item.generations) {
    const lease = record(raw)
    const build = record(lease?.build)
    demand(lease && typeof lease.instanceId === "string" && lease.instanceId.startsWith("inst_") &&
      typeof lease.generation === "string" && lease.generation.startsWith("gen_") && !generations.has(lease.generation) &&
      typeof lease.creator === "string" && lease.creator.startsWith("owner_") && scratchPort(lease.port as number) &&
      typeof lease.controlRoot === "string" && isAbsolute(lease.controlRoot) &&
      typeof lease.spawnOperation === "string" && lease.spawnOperation.startsWith("op_") &&
      ["reserved", "starting", "listening", "stopping", "released"].includes(String(lease.state)) &&
      (lease.nativeID === null || (typeof lease.nativeID === "string" && lease.nativeID.length > 0)) &&
      typeof lease.spawnIntent === "boolean" && typeof lease.childSpawnIntent === "boolean" && typeof lease.handed === "boolean" &&
      typeof lease.ptyShutdownUnconfirmed === "boolean" && typeof lease.createdAt === "string" && build,
      "malformed scratch generation")
    demand(validBuild(build), "invalid recorded build")
    validateSourceBinding(build, validateLaunch(lease.launch))
    validateStamp(lease.allocator)
    for (const key of ["runner", "child"]) if (lease[key] !== undefined) validateStamp(lease[key], true)
    for (const key of ["runnerPid", "childPid"]) demand(lease[key] === undefined ||
      (Number.isSafeInteger(lease[key]) && (lease[key] as number) > 0), "invalid pending spawned PID")
    for (const key of ["runner", "child"]) if (lease[key] !== undefined)
      demand(record(lease[key])!.pid === lease[`${key}Pid`], "spawned PID/identity conflict")
    demand(lease.state !== "listening" || (lease.nativeID && lease.runner && lease.child), "partial native listening binding")
    for (const key of ["deathProven", "childExitProven"]) demand(lease[key] === undefined || typeof lease[key] === "boolean", "invalid process death evidence")
    demand(!lease.childExitProven || (lease.childSpawnIntent && lease.childPid), "child exit lacks actual spawned PID")
    demand(!lease.deathProven || ((!lease.spawnIntent || lease.runnerPid) && (!lease.childSpawnIntent || lease.childPid)), "death proof cannot close a missing-PID spawn intent")
    demand(lease.startFailure === undefined || (lease.startFailure === PORT_TAKEN_BEFORE_LAUNCH && lease.spawnIntent && lease.runner &&
      (lease.state === "starting" || lease.state === "released") && !lease.childSpawnIntent && lease.childPid === undefined && lease.nativeID === null),
      "start failure conflicts with verified runner or native spawn evidence")
    demand(Object.keys(lease).every((key) => ["instanceId", "generation", "creator", "port", "build", "launch", "controlRoot", "spawnOperation", "state", "nativeID", "allocator",
      "spawnIntent", "childSpawnIntent", "runnerPid", "runner", "childPid", "child", "handed", "ptyShutdownUnconfirmed", "deathProven", "childExitProven", "startFailure", "createdAt"].includes(key)), "unexpected lease field")
    generations.add(lease.generation)
  }
  demand(item.current === undefined || generations.has(String(item.current)), "current generation missing")
  const marks = new Set<string>()
  for (const raw of item.clients) {
    const mark = validateClientMark(raw)
    const origin = (item.generations as ServerLease[]).find((lease) => lease.generation === mark.originGeneration)
    demand(!marks.has(mark.dependencyId) && origin, "duplicate client or client origin not recorded")
    demand(mark.watch && samePath(mark.watch.registrationFile, nativeFile(item.home)) && mark.watch.instanceId === origin.instanceId &&
      samePath(mark.watch.controlRoot, origin.controlRoot) && samePath(mark.watch.launch.driver, origin.launch.driver), "watch home/origin tuple conflicts")
    marks.add(mark.dependencyId)
  }
  demand(Object.keys(item).every((key) => ["schemaVersion", "home", "database", "revision", "current", "generations", "clients", "holds"].includes(key)), "unexpected home field")
  return item as HomeState
}
const provedPrivateWindows = new Set<string>()
const SCRATCH_SETUP = `Run scratch-parent to prepare the work-folder default or verify an override. It does not change permissions on an existing folder. If that folder is not private, choose a different work folder or set ${SCRATCH_ROOT_ENV} to a prepared private scratch parent. See "Owned scratch homes" in references/instance-lifecycle-v2.md. An existing home keeps its recorded scratch parent.`
function scratchBase(parent: string): string {
  const base = dirname(parent)
  demand(base !== parse(parent).root, `put ${SCRATCH_ROOT_ENV} inside a private base folder, not directly under the drive/filesystem root. ${SCRATCH_SETUP}`)
  return base
}
async function requireScratchPrivacy(parent: string, home?: string): Promise<void> {
  const base = scratchBase(parent), paths = home === undefined ? [base, parent] : [base, parent, home]
  if (process.platform === "linux") {
    // The base's own verdicts come first: on a Windows drive such as /mnt/c the filesystem is the reason to report, not
    // the permissions of the folders above it.
    for (const folder of paths) await requirePrivateLinuxRoot(folder)
    await requireLinuxFoldersAbove(base)
  } else if (process.platform === "win32") {
    // Every CLI/runner samples these boundaries independently; native HTTP callbacks can recheck the same paths many times.
    // Cache only this short-lived process's positive ACL sample. This is not a fence against ACL changes after a sample.
    const unchecked = paths.map((folder, index) => ({ folder, protectedRoot: index !== 2,
      key: `${index === 2 ? "child" : "protected"}:${folder}` })).filter(({ key }) => !provedPrivateWindows.has(key))
    if (unchecked.length) {
      await requirePrivateWindowsDirectories(unchecked)
      for (const { key } of unchecked) provedPrivateWindows.add(key)
    }
  }
}
/** Whether a privacy-check error says a folder was inspected and is not set up as required, or does not exist, as distinct
 * from an inspection or probe that failed or returned unusable evidence. Only those get the setup pointer. */
export function scratchSetupProblem(error: unknown): boolean {
  return error instanceof LinuxScratchRefusal || error instanceof WindowsPrivacyRefusal || missingScratchFolder(error)
}
// A refusal says how to set the folders up, not only what is wrong. The same error object is rethrown: callers tell a
// ContractError from I/O failure by its class, and a disappearance by its ENOENT code.
const scratchSetupRefusal = (error: unknown): never => {
  if (error instanceof Error && scratchSetupProblem(error)) error.message = `${error.message} ${SCRATCH_SETUP}`
  throw error
}
async function createDefaultScratchDirectory(folder: string): Promise<void> {
  await noRedirect(folder)
  if (process.platform === "win32") {
    const present = await lstat(folder).catch((error: unknown) => {
      if (record(error)?.code !== "ENOENT") throw error
    })
    if (!present) await createPrivateWindowsDirectory(folder)
    await noRedirect(folder)
    await requirePrivateWindowsDirectories([{ folder, protectedRoot: true }])
  } else {
    let created = false
    // One synchronous mkdir with a private mask: even a caller with umask 0777 never publishes an unusable leaf.
    // Restore the process mask before yielding or handling any other I/O.
    const mask = process.umask(0o077)
    try { mkdirSync(folder, { mode: 0o700 }); created = true }
    catch (error) { if (record(error)?.code !== "EEXIST") throw error }
    finally { process.umask(mask) }
    await noRedirect(folder)
    // A setgid parent can still pass down that bit. Never chmod a leaf created by someone else.
    if (created && ((await lstat(folder)).mode & 0o7000) !== 0) await chmod(folder, 0o700)
    await requirePrivateLinuxRoot(folder)
  }
}
/** The setup entry prepares only the two parent directories; it does not create a home or any records. */
export async function prepareScratchParent(): Promise<{ scratchParent: string; source: "override" | "work-folder" }> {
  const env = { ...process.env }, chosen = selectedScratch(env)
  await assertTestPaths([chosen.parent], env)
  const selected = await resolvedScratch(chosen), work = selected.work
  const { scratch: parent } = await authorityRoots(env, selected)
  demand(parent, NO_SCRATCH)
  const base = scratchBase(parent)
  await (async () => {
    if (work === undefined) await requireScratchPrivacy(parent)
    else {
      if (process.platform === "win32") await requireFixedDrive(work)
      else { await requireLocalLinuxPaths([work]); await requireLinuxFoldersAbove(base) }
      const seen = new Set<string>()
      await assertConfigAncestors(work, seen)
      await createDefaultScratchDirectory(base)
      await assertConfigAncestors(base, seen)
      await createDefaultScratchDirectory(parent)
    }
  })().catch(scratchSetupRefusal)
  await assertConfigAncestors(parent, new Set())
  return { scratchParent: parent, source: work === undefined ? "override" : "work-folder" }
}
export async function scratchHome(home: string, database?: string): Promise<{ home: string; database: string }> {
  demand(isLocalAbsolute(home), `explicit labeled direct child of ${SCRATCH_ROOT_ENV} required; owned home cannot become external`)
  await assertTestPaths([home])
  const selected = await resolvedScratch(selectedScratch(process.env)), supplied = dirname(resolve(home))
  const mismatch = `explicit labeled direct child of the selected scratch parent required; owned home cannot become external. If this home was recorded under ${supplied}, set ${SCRATCH_ROOT_ENV} to ${supplied}.`
  demand(samePath(supplied, selected.parent), mismatch)
  const { scratch: parent } = await authorityRoots(process.env, selected)
  demand(parent, NO_SCRATCH)
  home = await authorityPath(home)
  demand(exactPath(dirname(home), parent), mismatch)
  if (process.env[TEST_MODE_ENV] !== "1") await requireScratchPrivacy(parent, home).catch(scratchSetupRefusal)
  const markerPath = join(home, "test-root-owner.json")
  await noRedirect(markerPath)
  if (process.platform === "linux") await requireLocalLinuxPaths([markerPath])
  const marker = record(JSON.parse(await readFile(markerPath, "utf8")))
  demand((marker?.owner || marker?.owner_session) && marker?.purpose && marker.retention && marker.credential_free === true &&
    typeof marker.database === "string" && isLocalAbsolute(marker.database), "home marker must explicitly declare ownership, retention, credential_free:true and absolute contained database")
  if (process.env[TEST_MODE_ENV] === "1") await assertTestPaths([marker.database])
  const actualDatabase = await authorityPath(marker.database)
  demand(exactWithin(home, actualDatabase) && !exactPath(home, actualDatabase), "home marker must declare an absolute contained database")
  demand(database === undefined || (isLocalAbsolute(database) && await sameAuthorityPath(database, actualDatabase)), "explicit DB differs from marked home")
  if (process.platform === "linux") {
    const files = [nativeFile(home), `${actualDatabase}-wal`, `${actualDatabase}-shm`]
    await Promise.all(files.map(noRedirect))
    await requireLocalLinuxPaths([actualDatabase, ...files])
  }
  return { home, database: actualDatabase }
}
const setupRootHint = `Choose a work folder whose parent folders do not contain those settings or skills, or set ${SCRATCH_ROOT_ENV} to a prepared private scratch parent with that property. Then run scratch-parent.`
async function assertConfigAncestors(start: string, seen: Set<string>, home?: string): Promise<void> {
  const names = [".opencode", ".claude", ".agents", "opencode.json", "opencode.jsonc"]
  const remedy = home === undefined ? setupRootHint : "Choose a project whose parent folders do not contain those settings or skills."
  const unproved = (candidate: string): never => { throw new Error(`Cannot inspect ${candidate} for outside configuration or skills. ${remedy}`) }
  // The spelling handed to Core can have a different parent chain than its real path (junctions, subst, symlinks).
  const final = await realpath(start).catch(() => unproved(start))
  for (const first of [resolve(start), final]) for (let at = first; ; at = dirname(at)) {
    const parent = await realpath(at).catch(() => unproved(at))
    if (!seen.has(parent)) {
      seen.add(parent)
      for (const name of names) {
        const compatibility = name === ".claude" || name === ".agents"
        const candidate = compatibility ? join(parent, name, "skills") : join(parent, name)
        const item = await lstat(candidate).catch((error: unknown) => {
          const code = record(error)?.code
          if (code === "ENOENT" || (compatibility && code === "ENOTDIR")) return undefined
          return unproved(candidate)
        })
        if (!item) continue
        if (compatibility) {
          // Core's compatibility plugin scans only the skills directory, not the rest of either tree.
          if (!item.isDirectory() && !item.isSymbolicLink()) continue
          if (home !== undefined && exactPath(parent, home) && item.isDirectory() && !item.isSymbolicLink() &&
            exactWithin(home, await authorityPath(candidate).catch(() => unproved(candidate)))) continue
        }
        throw new Error(`Cannot isolate the test home: OpenCode would read outside configuration or skills at ${candidate}. ${remedy}`)
      }
    }
    if (dirname(at) === at) break
  }
}
export async function assertOwnedLocation(home: string, location: string): Promise<void> {
  demand(isLocalAbsolute(location), "owned project must be an absolute local directory")
  home = await authorityPath(home)
  const seen = new Set<string>()
  await assertConfigAncestors(dirname(home), seen)
  await assertConfigAncestors(location, seen, home)
}
export async function assertFreshHome(home: string, lock?: Lock, database?: string): Promise<void> {
  const allowed = new Set(["test-root-owner.json", "config", "project", ...(lock ? ["interlink-v2"] : [])])
  const refusal = "fresh scratch home may contain only its marker, contained config/opencode setup, and an empty project directory; do not adopt another home's data"
  if (database) demand(!await lstat(database).then(() => true, (error: unknown) => { if (record(error)?.code === "ENOENT") return false; throw error }),
    "fresh scratch home database already exists; no adoption")
  for (const item of await readdir(home, { withFileTypes: true })) {
    demand(allowed.has(item.name) && !item.isSymbolicLink(), refusal)
    const folder = join(home, item.name)
    await noRedirect(folder)
    if (item.name === "test-root-owner.json") { demand(item.isFile(), refusal); continue }
    demand(item.isDirectory(), refusal)
    if (item.name === "project") { demand((await readdir(folder)).length === 0, refusal); continue }
    if (item.name === "interlink-v2") {
      demand(lock && (await readdir(folder)).every((name) => name === basename(lock.canonicalPath) || name === basename(lock.intentPath)), refusal)
      continue
    }
    for (const child of await readdir(folder)) {
      demand(child === "opencode", refusal)
      const config = join(folder, child), stack = [config]
      while (stack.length) {
        const current = stack.pop()!
        await noRedirect(current)
        for (const nested of await readdir(current, { withFileTypes: true })) {
          demand(!nested.isSymbolicLink() && (nested.isFile() || nested.isDirectory()), refusal)
          if (nested.isDirectory()) stack.push(join(current, nested.name))
        }
      }
    }
  }
}
export async function readHome(home: string): Promise<HomeState | undefined> {
  const path = await authorityPath(join(homeDirectory(home), "servers.json"))
  const present = await lstat(path).catch((error: unknown) => {
    if (record(error)?.code === "ENOENT") return undefined
    throw new Error("home authority cannot be inspected")
  })
  if (!present) return undefined // A fresh home has no ledger to read.
  demand(present.isFile() && !present.isSymbolicLink(), "home authority is not a regular file")
  const declared = await scratchHome(home) // Includes scratch privacy, before parsing owned ledger data.
  if (process.platform === "linux") await requireLocalLinuxPaths([path])
  const bytes = await readFile(path, "utf8").catch(() => { throw new Error("home authority cannot be read") })
  const state = validateHomeState(JSON.parse(bytes))
  demand(await sameAuthorityPath(state.home, declared.home) && state.generations.length, "home authority path or public generations missing")
  demand(await sameAuthorityPath(declared.database, state.database), "home marker and recorded database differ")
  const root = (await authorityRoots()).control
  for (const lease of state.generations) {
    await assertCreatingDriver(lease.launch, true) // Historical boots are readable; only current bindings can talk to a process.
    await assertRecordSource(lease.build, lease.launch)
    demand(await sameAuthorityPath(root, lease.controlRoot), "recorded control root differs; no port/lock namespace fallback")
  }
  for (const mark of state.clients) {
    const origin = state.generations.find((lease) => lease.generation === mark.originGeneration)!
    const watch = mark.watch!
    demand(await sameAuthorityPath(watch.registrationFile, nativeFile(declared.home)) &&
      await sameAuthorityPath(watch.controlRoot, origin.controlRoot) && await sameAuthorityPath(watch.launch.driver, origin.launch.driver),
      "watch home/origin tuple conflicts")
  }
  await requireStateRoot(state.generations[0]!.controlRoot)
  return state
}
export const currentServer = (state: HomeState): ServerLease | undefined => state.generations.find((lease) => lease.generation === state.current)
export async function saveHome(lock: Lock, state: HomeState): Promise<void> {
  demand(lock.key === "home" && await sameAuthorityPath(lock.directory, homeDirectory(state.home)), "home authority requires the home admission lock")
  const before = await readHome(state.home)
  demand((before?.revision ?? 0) === state.revision && (!before || await sameAuthorityPath(before.database, state.database)), "home revision/database changed")
  for (const prior of before?.generations ?? []) {
    const next = state.generations.find((lease) => lease.generation === prior.generation)
    demand(next && ["instanceId", "generation", "creator", "port", "build", "launch", "controlRoot", "spawnOperation", "allocator", "createdAt"].every((key) =>
      stable(prior[key as keyof ServerLease]) === stable(next[key as keyof ServerLease])) &&
      (!prior.nativeID || prior.nativeID === next.nativeID) && (!prior.handed || next.handed), "immutable generation/build/native binding changed")
    for (const key of ["runner", "child", "runnerPid", "childPid"] as const)
      demand(prior[key] === undefined || stable(prior[key]) === stable(next[key]), "recorded spawned identity cannot be replaced")
    demand(prior.state !== "released" || next.state === "released", "released process generation cannot reopen")
    demand(prior.state !== "stopping" || ["stopping", "released"].includes(next.state), "uncertain stopping generation cannot reopen")
    demand((!prior.spawnIntent || next.spawnIntent) && (!prior.childSpawnIntent || next.childSpawnIntent), "spawn intent cannot be erased")
    demand((!prior.deathProven || next.deathProven) && (!prior.childExitProven || next.childExitProven), "positive process death evidence cannot be revoked")
    demand(prior.startFailure === undefined || next.startFailure === prior.startFailure, "recorded start failure cannot be changed")
  }
  state.revision++
  await atomicJson(lock, join(lock.directory, "servers.json"), state, validateHomeState)
}
