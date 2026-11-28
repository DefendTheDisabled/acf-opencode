// CP-ocp-112. Captured work-folder records: readers never consult a later caller/runner environment.
import { mkdir, open, readFile, readdir, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { tmpdir } from "node:os"
import { assertTestPaths, isLocalAbsolute, noRedirect, pathWithin, samePath, TEST_MODE_ENV, TEST_ROOT_ENV } from "./state.ts"
import { demand, type NativeClient, record } from "./wire.ts"

export const WORK_HOLD = "released only by Interlink's exact-exit repair"
const PURPOSE = "Interlink v2 viewer roots"
const RELEASE = "When Interlink exact-exit repair has released every viewer root; never by age"
export const workBase = (directory: string) => join(directory, "acf-interlink-v2")
const cache = new Map<string, string | undefined>()
const unavailable = new Set<string>()
type Resolution = { retry: boolean; path?: string }
const inside = (parent: string, child: string) => {
  const rel = relative(parent, child)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
const overlaps = (work: string, system: string) => inside(system, work) || inside(work, system)
function ignored(value: string, reason: string): undefined {
  console.warn("Interlink agent work folder ignored", { value, reason }); return undefined
}
/** Same nested-temp handoff as Core util/global-temp.ts, then its canonical OS-system-temp path. */
async function systemTemporaryDirectory(env: NodeJS.ProcessEnv) {
  const current = tmpdir(), inherited = env.OPENCODE_SYSTEM_TMPDIR
  const system = inherited && isAbsolute(inherited) && samePath(join(inherited, "opencode"), current) ? dirname(resolve(current)) : current
  return realpath(system)
}
function configured(raw: unknown): string | undefined {
  demand(Array.isArray(raw), "native config entries are not an array; no watch admitted")
  // GET /api/config returns normalized entries, lowest -> highest; Core WorkDir reads only the top-level key.
  for (let i = raw.length - 1; i >= 0; i--) {
    const entry = record(raw[i])
    if (entry?.type !== "document") continue
    const info = record(entry.info); demand(info, "native config document malformed; no watch admitted")
    const value = info.work_dir
    if (value === undefined) continue
    demand(typeof value === "string", "native work folder is not a string; no watch admitted")
    return value
  }
  return undefined
}
async function confineTestCandidate(value: string): Promise<{ location: string; check?: (actual: string) => Promise<void> }> {
  const testing = process.env[TEST_MODE_ENV] === "1", suffix: string[] = []
  if (testing) {
    const root = process.env[TEST_ROOT_ENV]
    demand(root && isLocalAbsolute(value) && pathWithin(root, value) && !samePath(root, value),
      "TEST SAFETY: work folder must be below the explicit marked test root")
    await assertTestPaths([]) // Prove the marked root and its control/scratch bindings before resolving the candidate.
  }
  // Preflight the nearest existing spelling before mkdir: WT would split a resolved semicolon too.
  for (let ancestor = resolve(value);;) {
    const actual = await realpath(ancestor).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return undefined; throw e })
    if (actual !== undefined) {
      demand(!actual.includes(";"), "Windows Terminal would split the resolved viewer work folder at ';'; choose a path without ';' or go headless explicitly")
      if (!testing) return { location: value }
      const location = join(actual, ...suffix)
      // A fixture may exercise a contained alias. Never give its mutable spelling to mkdir after checking its target.
      await assertTestPaths([location])
      return { location, check: async (actual) => {
        demand(actual === await realpath(location), "TEST SAFETY: requested work folder no longer resolves to the confined location")
      } }
    }
    demand(dirname(ancestor) !== ancestor, "viewer work folder has no inspectable existing ancestor")
    if (testing) suffix.unshift(basename(ancestor))
    ancestor = dirname(ancestor)
  }
}
/** Mirror final Core work-dir.ts (4b511b9e): cache resolutions/rejections, retry unavailable paths; disjoint OS temp in BOTH directions. */
async function canonical(value: string, system: string, key: string): Promise<Resolution> {
  if (!isAbsolute(value)) return { retry: false, path: ignored(value, "not an absolute path") }
  if (overlaps(resolve(value), system)) return { retry: false, path: ignored(value, "overlaps the OS temp folder") }
  const requested = value
  const { location, check } = await confineTestCandidate(requested)
  const real = await mkdir(location, { recursive: true }).then(() => realpath(requested)).catch(() => undefined)
  if (real === undefined) {
    if (!unavailable.has(key)) console.warn("Interlink agent work folder could not be created; retried on later requests", { value: requested })
    unavailable.add(key)
    return { retry: true }
  }
  unavailable.delete(key)
  if (check) await check(real)
  await assertTestPaths([real])
  if (overlaps(real, system)) return { retry: false, path: ignored(requested, "overlaps the OS temp folder") }
  return { retry: false, path: real }
}
/** Capture only at watch creation. No usable source means the public control-root fallback; transport/shape uncertainty refuses. */
export async function resolveWatchWorkDir(client: Pick<NativeClient, "request">, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const value = env.OPENCODE_WORK_DIR || configured(await client.request("GET", "/api/config"))
  if (!value) return undefined
  demand(!value.includes(";"), "Windows Terminal would split the viewer work folder at ';'; choose a path without ';' or go headless explicitly")
  const system = await systemTemporaryDirectory(env), key = `${value}\0${system}`
  if (cache.has(key)) return cache.get(key)
  const result = await canonical(value, system, key)
  if (result.retry) return undefined
  cache.set(key, result.path); return result.path
}
function validOwner(value: unknown) {
  const item = record(value)
  return item && typeof item.session === "string" && !!item.session.trim() && item.project === "acf-instance-interlink" &&
    item.purpose === PURPOSE && item.release === RELEASE && item.hold === WORK_HOLD &&
    Object.keys(item).every((key) => ["session", "project", "purpose", "release", "hold"].includes(key))
}
export async function requireWorkOwner(directory: string): Promise<void> {
  const root = workBase(directory), file = join(root, "owner.json")
  await assertTestPaths([root, file]); await noRedirect(root); await noRedirect(file)
  const bytes = await readFile(file, "utf8").catch(() => undefined)
  demand(bytes !== undefined && validOwner(JSON.parse(bytes)), "Interlink work-root owner missing or different; retain for owner resolution")
}
export async function ensureWorkOwner(directory: string, session?: string): Promise<void> {
  const root = workBase(directory), file = join(root, "owner.json")
  await assertTestPaths([root, file]); await noRedirect(root); await mkdir(root, { recursive: true }); await noRedirect(root); await noRedirect(file)
  const bytes = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return undefined; throw e })
  if (bytes === undefined) {
    demand((await readdir(root)).length === 0, "unmarked nonempty Interlink work root; owner resolution required")
    // No target-session attribution: a non-agent invocation has no known creating session. Its explicit hold keeps it held.
    const owner = { session: session && /^ses_[A-Za-z0-9]+$/.test(session) ? session : "unknown (non-agent CLI)",
      project: "acf-instance-interlink", purpose: PURPOSE, release: RELEASE, hold: WORK_HOLD }
    const handle = await open(file, "wx")
    try { await handle.writeFile(`${JSON.stringify(owner, null, 2)}\n`); await handle.sync() } finally { await handle.close() }
  }
  await requireWorkOwner(directory)
}
