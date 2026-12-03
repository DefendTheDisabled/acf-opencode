import { realpathSync, statSync } from "node:fs"
import { createHash } from "node:crypto"
import { lstat, readFile, readdir, readlink, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { type Build, type LaunchDescription, type ViewerRootHints, DRIVER, GIT_PROFILE_PATHS, VIEWER_ROOT_ENVS, assertCreatingDriver, checkoutRoot, isLocalAbsolute,
  authorityPath, exactPath, exactWithin, noRedirect, sameAuthorityPath, scratchRoot, validateLaunch } from "./state.ts"
import { systemPowerShell } from "./windows.ts"
import { linuxHost } from "./linux.ts"
import { demand, record } from "./wire.ts"

export { assertCreatingDriver, checkoutRoot }
const SKILL = "acf/skills/sub-instance-interlink"
// Explicit launch-time files. Review this list and the workspace roots when the fork's launch closure changes.
const SHIPPED = ["oc-interlink-v2.ts", "watch-window.ts", "bunfig.toml", ...["collector", "diagnostics", "lifecycle", "linux", "query",
  "source", "state", "target", "watch", "windows", "wire", "work-dir"].map((name) => `v2/${name}.ts`),
  "v2/launch/attach-watch.ps1", "v2/launch/process-proof.ps1"].map((file) => `${SKILL}/${file}`)
const TRACKED = [...SHIPPED, "package.json", "packages/cli/package.json", "packages/cli/src/index.ts"]
const PACKAGES = ["packages", "packages/plugins", "packages/data", "services"]
const APP_DECLARATION = "packages/app/src/custom-elements.d.ts"
const APP_DECLARATION_LINK = "../../ui/src/custom-elements.d.ts"
const NEVER_DESCEND = new Set(["node_modules", ".git"])
const CONFIG = /^(?:package\.json|[tj]sconfig[^/]*\.json|bunfig\.toml)$/i
const LOAD = /\.(?:[cm]?[jt]s|jsx|tsx|jsonc?|node|wasm|css|svg|html|txt|md|sql|ya?ml|ps1)$/i
const repoPath = (root: string, file: string) => process.platform === "win32" ? relative(root, file).replaceAll("\\", "/") : relative(root, file)

export function requireManagedHost(): void {
  demand(process.platform === "win32" || process.platform === "linux", "Managed scratch supports Windows and Linux (tested on Windows 10 and Ubuntu 24.04 under WSL2)")
}
function executable(found: string | undefined, name: string): string {
  demand(found && isLocalAbsolute(found), `required local ${name} executable not found on the installed toolchain PATH`)
  return realpathSync.native(found)
}
function optionalExecutable(found: string | null): string | undefined {
  try {
    if (!found || !isLocalAbsolute(found)) return
    const path = realpathSync.native(found)
    if (isLocalAbsolute(path) && statSync(path).isFile()) return path
  } catch { /* No tool available through that path. */ }
}
export const captureLinuxHost = () => linuxHost(executable(Bun.which("ss") ?? undefined, "ss"))
// A Store App Execution Alias is not a local PowerShell binary; adding its parent would expose every other alias.
export function optionalPowerShellDirectory(candidates: Array<() => string | null | undefined>): string | undefined {
  const store = /(?:^|[\\/])WindowsApps(?:[\\/]|$)/i
  for (const candidate of candidates) try {
    const found = candidate()
    if (!found || store.test(found) || !isLocalAbsolute(found)) continue
    const exe = realpathSync.native(found), folder = dirname(exe)
    if (!store.test(exe) && isLocalAbsolute(exe) && !folder.includes(";") && statSync(exe).isFile()) return folder
  } catch { /* Optional: unresolved aliases and missing MSI installations do not prevent a test home launch. */ }
  return undefined
}
export function captureLaunch(scratchParent: string): LaunchDescription {
  requireManagedHost()
  const win = process.platform === "win32"
  const bun = executable(process.execPath, "Bun")
  const git = optionalExecutable(Bun.which(win ? "git.exe" : "git"))
  const rg = optionalExecutable(Bun.which(win ? "rg.exe" : "rg"))
  const powershell = win ? systemPowerShell() : ""
  const pwsh = win ? optionalPowerShellDirectory([() => Bun.which("pwsh.exe"),
    () => process.env.ProgramFiles && join(process.env.ProgramFiles, "PowerShell", "7", "pwsh.exe")]) : undefined
  const linux = win ? undefined : captureLinuxHost()
  const system = win ? dirname(dirname(dirname(powershell))) : "/usr/bin"
  const dirs = [dirname(bun), ...(git ? [dirname(git)] : []), ...(rg ? [dirname(rg)] : []), ...(pwsh ? [pwsh] : []),
    ...(win ? [dirname(powershell), system, dirname(system)] : [dirname(linux!.ss), system, "/bin"])]
  const delimiter = win ? ";" : ":"
  demand(dirs.every((dir) => isLocalAbsolute(dir) && !dir.includes(delimiter)), "tool directories cannot be represented by a literal child PATH")
  const gitConfig = Object.fromEntries(Object.entries(GIT_PROFILE_PATHS).flatMap(([key, name]) =>
    process.env[name] === undefined ? [] : [[key, process.env[name]]]))
  return validateLaunch({ version: 1, driver: realpathSync.native(DRIVER), bun, bunVersion: Bun.version, ...(git ? { git } : {}), powershell,
    path: [...new Set(dirs)].join(delimiter), scratchRoot: scratchParent,
    gitConfig, ...(rg ? {} : { ripgrepMissing: true }), ...(linux ? { linux } : {}) })
}
let notedMissingRipgrep = false
export function noteMissingRipgrep(launch: LaunchDescription): void {
  if (launch.ripgrepMissing && !notedMissingRipgrep) {
    notedMissingRipgrep = true
    console.warn("Interlink: ripgrep (rg) was not found on PATH. Launch continues; grep and glob will fail in a fresh scratch home.")
  }
}
// Bun 1.4.4 direct invocation requires --config=<file>; the separated spelling can exit 0 without running the entry.
const configArg = (driver: string) => `--config=${join(dirname(driver), "bunfig.toml")}`
export const bunArgv = (launch: LaunchDescription): string[] => [launch.bun, configArg(launch.driver), "--no-env-file", "--no-install"]
// No `--conditions=browser` (here, which viewers and owned `serve --service` children use, or in linuxAttachRecipe): it
// resolves solid-js and solid-js/web to their browser builds, and on OpenTUI 0.9 a Windows viewer started that way died at
// start with "document is not defined". acf's own launcher runs the TUI and the service without it.
export const nativeArgv = (build: Build, launch: LaunchDescription): string[] =>
  [...bunArgv(launch), "--preload", build.preload, build.entry]
const posixQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
export const shellQuote = (value: string) => process.platform === "win32" ? `'${value.replaceAll("'", "''")}'` : posixQuote(value)
export function driverRecipe(launch?: LaunchDescription): string {
  const driver = launch?.driver ?? DRIVER
  return `${process.platform === "win32" ? "& " : ""}${shellQuote(launch?.bun ?? process.execPath)} ${shellQuote(configArg(driver))} --no-env-file --no-install ${shellQuote(driver)}`
}
export function linuxAttachRecipe(directory: string, url: string, sessionID: string, hints: ViewerRootHints): string {
  const root = resolve(dirname(DRIVER), "..", "..", "..")
  // Unset ambient hints even for an external attach launched from another owned viewer's terminal.
  const variables = VIEWER_ROOT_ENVS.flatMap((key) => hints[key] === undefined ? [] : [`${key}=${hints[key]}`])
  return ["/usr/bin/env", ...VIEWER_ROOT_ENVS.flatMap((key) => ["-u", key]), ...variables,
    process.execPath, configArg(DRIVER), "--no-env-file", "--no-install",
    "--preload", join(root, "packages", "tui", "node_modules", "@opentui", "solid", "scripts", "preload.js"),
    join(root, "packages", "cli", "src", "index.ts"), directory, "--server", url, "--session", sessionID].map(posixQuote).join(" ")
}

export function gitDiagnostic(stderr: string): string | undefined {
  const lines = stderr.trim().split(/\r?\n/).map((line) => line.trim())
  const line = (lines.find((item) => /^(?:fatal|error):/i.test(item)) || lines[0])?.replace(/[\x00-\x1f\x7f]/g, " ")
  return line && line.length > 240 ? `${line.slice(0, 110)} … ${line.slice(-127)}` : line || undefined
}
class GitSampleDeadline extends Error {}
function gitBytes(git: string, root: string, args: string[], timeout: number, config?: LaunchDescription["gitConfig"], unborn = false): Buffer {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  if (config) {
    const names = Object.entries(GIT_PROFILE_PATHS) as Array<[keyof typeof GIT_PROFILE_PATHS, string]>
    for (const name of Object.keys(env)) if (names.some(([, selected]) => name.toUpperCase() === selected)) delete env[name]
    for (const [key, name] of names) if (Object.hasOwn(config, key)) env[name] = config[key]
  }
  // Honor Git's normal config and EOL/ownership policy. Only this Git child gets the original config paths,
  // because the server/watch runner and native child have independently isolated HOME/XDG.
  Object.assign(env, { GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" })
  const label = `source custody: Git ${args[0]}${args[1] === "--error-unmatch" ? " required tracked files" : ""}`
  const result = (() => {
    try {
      return Bun.spawnSync([git, "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args],
        { cwd: root, env, windowsHide: true, timeout, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    } catch { throw new Error(`${label} could not start; check the selected executable and checkout`) }
  })()
  if (result.exitedDueToTimeout) throw new GitSampleDeadline(`${label} did not finish within ${timeout} ms`)
  if (unborn && result.exitCode === 1 && result.stdout.length === 0 && result.stderr.length === 0) return result.stdout
  const diagnostic = result.exitCode === 0 ? undefined : gitDiagnostic(result.stderr.toString())
  demand(result.exitCode === 0, `${label} ${result.exitCode === null ? `did not finish within ${timeout} ms` : `failed (exit ${result.exitCode})`}${diagnostic ? `: ${diagnostic}` : ""}`)
  return result.stdout
}
export const gitRead = (git: string, root: string, args: string[], timeout = 10_000, config?: LaunchDescription["gitConfig"]): string =>
  gitBytes(git, root, args, timeout, config).toString()

export function cleanCommit(root: string, git: string, config?: LaunchDescription["gitConfig"]): string {
  const commit = gitRead(git, root, ["rev-parse", "--verify", "HEAD^{commit}"], 10_000, config).trim()
  demand(/^[a-f0-9]{40}$/.test(commit) && gitRead(git, root, ["status", "--porcelain=v1", "--untracked-files=no"], 10_000, config).trim() === "",
    "native launch requires this driver's committed, tracked-clean checkout")
  return commit
}

async function listed(directory: string, optional: boolean) {
  try { return await readdir(directory, { withFileTypes: true }) } catch (error) {
    if (optional && record(error)?.code === "ENOENT") return []
    throw error
  }
}
/** The source/load scan, held constant for Git and archive launches. Never descend into installed workspace links. */
async function inventory(root: string) {
  const start = performance.now()
  const remaining = () => Math.floor(10_000 - (performance.now() - start))
  const tick = () => demand(remaining() > 0, "source custody: candidate walk exceeded 10 seconds")
  const trackedScope = new Set<string>([SKILL, ...TRACKED])
  const candidate = new Map<string, string>()
  const add = (directory: string, name: string) => {
    const rel = repoPath(root, join(directory, name))
    candidate.set(rel, rel)
  }
  const checkDirectory = async (file: string, optional: boolean) => {
    const type = await lstat(file).catch((error: unknown) => {
      if (optional && record(error)?.code === "ENOENT") return undefined
      throw error
    })
    if (!type) return false
    demand(type.isDirectory() && !type.isSymbolicLink() && await authorityPath(file).then((actual) => exactWithin(root, actual), () => false),
      `source custody: redirected or non-directory source path ${repoPath(root, file)}`)
    return true
  }
  const configs = async (directory: string, tree = false) => {
    tick()
    for (const item of await listed(directory, false)) if (CONFIG.test(item.name)) {
      demand(item.isFile() && !item.isSymbolicLink(), `source custody: unreadable/redirected module config ${repoPath(root, join(directory, item.name))}`)
      add(directory, item.name)
      if (!tree) trackedScope.add(repoPath(root, join(directory, item.name)))
    }
  }
  const walk = async (directory: string, optional = false): Promise<void> => {
    tick()
    if (!await checkDirectory(directory, optional)) return
    const stack = [directory]
    while (stack.length) {
      tick()
      const current = stack.pop()!
      for (const item of await listed(current, false)) {
        if (NEVER_DESCEND.has(item.name.toLowerCase())) continue
        const path = join(current, item.name), rel = repoPath(root, path)
        // The fork tracks this type-only alias on Linux. Inventory the literal link, never descend or dereference it.
        if (rel === APP_DECLARATION && item.isSymbolicLink() && await readlink(path) === APP_DECLARATION_LINK) {
          add(current, item.name)
          continue
        }
        demand(!item.isSymbolicLink(), `source custody: redirected in-scope path ${rel}`)
        if (item.isDirectory()) { if (await checkDirectory(path, false)) stack.push(path); continue }
        if (CONFIG.test(item.name) || LOAD.test(item.name)) demand(item.isFile(), `source custody: unreadable/non-regular load candidate ${rel}`)
        if (item.isFile()) add(current, item.name)
      }
    }
    trackedScope.add(repoPath(root, directory))
  }
  let place = SKILL
  const result = (async () => {
    try {
      await walk(join(root, SKILL))
      place = "root module config"; await configs(root)
      for (const base of PACKAGES) {
        place = base; tick()
        const parent = join(root, base)
        if (!await checkDirectory(parent, true)) continue
        for (const item of await listed(parent, false)) {
          if (NEVER_DESCEND.has(item.name.toLowerCase()) || [".state", ".cache"].includes(item.name.toLowerCase())) continue
          const folder = join(parent, item.name)
          demand(!item.isSymbolicLink(), `source custody: redirected workspace package path ${repoPath(root, folder)}`)
          if (!item.isDirectory() || !await checkDirectory(folder, false) || !(await listed(folder, false)).some((child) => child.name.toLowerCase() === "package.json")) continue
          place = repoPath(root, folder); await checkDirectory(folder, false)
          await configs(folder); await walk(join(folder, "src"), true)
        }
      }
      tick()
      return { scanned: [...trackedScope], candidate }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("source custody:")) throw error
      throw new Error(`source custody: cannot inspect ${place}; untracked load candidates unresolved`)
    }
  })()
  // Individual filesystem calls may block on a problematic volume. No launch follows a timeout.
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([result, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`source custody: candidate walk timed out at ${place}`)), 10_000)
    })])
  } finally { clearTimeout(timer) }
}

// Windows may spell the same directory differently from Git's index. List the index, not the filesystem,
// without case-sensitive pathspecs there; only the already-bounded set of load candidates is compared.
const sourceIndex = (scanned: string[]) => ["ls-files", "-v", "-z", ...(process.platform === "win32" ? [] : ["--", ...scanned])]
function uniqueCaseNames(names: Iterable<string>) {
  const result = new Map<string, string | null>()
  for (const name of names) {
    const key = name.toLowerCase()
    result.set(key, result.has(key) ? null : name)
  }
  return result
}
async function compareCandidates(root: string, candidate: Map<string, string>, index: string, tick: () => void) {
  const tracked = new Set<string>(), hidden = new Set<string>()
  for (const row of index.split("\0").filter(Boolean)) {
    const path = row.slice(2), status = row[0]!
    tracked.add(path)
    if (status === "S" || status !== status.toUpperCase()) hidden.add(path) // skip-worktree and assume-unchanged.
  }
  const names = process.platform === "win32" ? uniqueCaseNames(candidate.keys()) : undefined
  const indexNames = names && uniqueCaseNames(tracked)
  const untracked: string[] = [], excludedFromStatus: string[] = []
  for (const path of candidate.keys()) {
    let indexed = tracked.has(path) ? path : undefined
    if (!indexed && names?.get(path.toLowerCase()) === path) {
      const spelling = indexNames?.get(path.toLowerCase())
      tick()
      if (spelling && await sameAuthorityPath(join(root, path), join(root, spelling)).catch(() => false)) indexed = spelling
    }
    if (!indexed) untracked.push(path)
    else if (hidden.has(indexed)) excludedFromStatus.push(path)
  }
  tick()
  return { untracked, excludedFromStatus }
}

/** Qualification only: do not hide an untracked source candidate in a clean release proof. */
export async function checkCandidates(root: string, git: string, config?: LaunchDescription["gitConfig"]): Promise<{ elapsedMs: number; scanned: string[] }> {
  const start = performance.now(), { scanned, candidate } = await inventory(root)
  const left = Math.floor(10_000 - (performance.now() - start))
  demand(left > 0, "source custody: candidate walk/tracked comparison exceeded 10 seconds")
  const { untracked, excludedFromStatus } = await compareCandidates(root, candidate, gitRead(git, root, sourceIndex(scanned), left, config),
    () => demand(performance.now() - start < 10_000, "source custody: candidate walk/tracked comparison exceeded 10 seconds"))
  demand(!untracked.length, `source custody: untracked load candidate ${untracked[0]}`)
  demand(!excludedFromStatus.length, `source custody: Git status excludes load candidate ${excludedFromStatus[0]}`)
  return { scanned, elapsedMs: performance.now() - start }
}

const SOURCE_SAMPLE_MS = 10_000, CANDIDATE_HASH_LIMIT = 64 * 1024 * 1024
export async function workingSource(root: string, git: string | undefined, config?: LaunchDescription["gitConfig"],
  budget: { gitMs?: number; candidateBytes?: number } = {}): Promise<Pick<Build, "commit" | "source">> {
  const { scanned, candidate } = await inventory(root) // A Git timeout cannot bypass the filesystem custody check.
  let files = [...candidate.values()]
  let commit: string | null = null
  const digest = createHash("sha256")
  const add = (bytes: string | Buffer) => { digest.update(`${Buffer.byteLength(bytes)}:`); digest.update(bytes) }
  if (git) {
    const deadline = performance.now() + (budget.gitMs ?? SOURCE_SAMPLE_MS)
    const timeLeft = () => {
      const left = Math.floor(deadline - performance.now())
      if (left < 1) throw new GitSampleDeadline("source sampling deadline")
      return left
    }
    const sample = (args: string[], unborn = false) => gitBytes(git, root, args, timeLeft(), config, unborn)
    try {
      demand(exactPath(await authorityPath(sample(["rev-parse", "--show-toplevel"]).toString().trim()), root), "driver is not in its own checkout")
      const head = sample(["rev-parse", "--quiet", "--verify", "HEAD^{commit}"], true).toString().trim()
      if (head) {
        demand(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head), "source receipt could not identify the checkout's Git commit")
        commit = head
      }
      const { untracked, excludedFromStatus } = await compareCandidates(root, candidate, sample(sourceIndex(scanned)).toString(), timeLeft)
      files = [...untracked, ...excludedFromStatus]
      const status = sample(["status", "--porcelain=v1", "-z", "--untracked-files=no"])
      if (commit && !status.length && !files.length) return { commit }
      add(status)
      if (status.length) {
        const diff = ["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"]
        add(sample([...diff, "--cached", ...(commit ? [commit] : []), "--"]))
        add(sample([...diff, "--"]))
      }
    } catch (error) {
      if (!(error instanceof GitSampleDeadline)) throw error
      return { commit, source: { state: "dirty", digest: "unavailable", reason: "git-deadline" } }
    }
  }
  const state = git ? "dirty" : "no-git"
  add(JSON.stringify([state, commit]))
  let left = budget.candidateBytes ?? CANDIDATE_HASH_LIMIT, partial = false
  for (const relativePath of files.sort()) {
    const file = join(root, relativePath)
    const hash = createHash("sha256")
    if (relativePath === APP_DECLARATION && (await lstat(file)).isSymbolicLink()) {
      const target = await readlink(file)
      demand(target === APP_DECLARATION_LINK, `source custody: redirected in-scope path ${relativePath}`)
      hash.update(`link:${target}`)
    } else {
      await noRedirect(file)
      const size = (await lstat(file)).size
      if (size > left) {
        partial = true; add(JSON.stringify([relativePath, "not hashed", size])); continue
      }
      left -= size
      for await (const chunk of Bun.file(file).slice(0, size).stream()) hash.update(chunk)
    }
    add(JSON.stringify([relativePath, hash.digest("hex")]))
  }
  return { commit, source: { state, digest: digest.digest("hex"), ...(partial ? { partial: true, reason: "candidate-byte-limit" } : {}) } }
}

// A new launch is not a freeze: a bounded snapshot may be incomplete, but cannot erase evidence of a changed input
// or replace the containing tree. A clean admission requires a second clean sample; an incomplete one is never clean.
export function samePendingBuild(expected: Build, observed: Build): boolean {
  if (!(exactPath(expected.packageDir, observed.packageDir) && exactPath(expected.entry, observed.entry) && exactPath(expected.preload, observed.preload))) return false
  if (expected.source?.digest === "unavailable") return observed.source?.state !== "no-git" &&
    !(expected.commit && observed.commit && expected.commit !== observed.commit)
  if (!expected.source || !observed.source) return !expected.source && !observed.source && expected.commit === observed.commit
  if (expected.source.state !== observed.source.state || (expected.commit && observed.commit && expected.commit !== observed.commit)) return false
  if (observed.source.digest === "unavailable") return true
  return expected.commit === observed.commit && expected.source.digest === observed.source.digest && expected.source.partial === observed.source.partial
}

// The tested version is an advisory baseline, not the checkout's launch floor.
const RELEASE_TESTED_BUN = "1.4.4"
const BUN_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
function isBunVersion(version: string): boolean {
  const match = BUN_VERSION.exec(version)
  return match?.[0] === version && !match[1]?.split(".").some((part) => /^0\d+$/.test(part))
}
let notedNewerBun = false
export function checkNativeBun(packageManager: unknown, actual: string, quiet = false): void {
  const minimum = typeof packageManager === "string" && packageManager.startsWith("bun@") ? packageManager.slice(4) : ""
  demand(isBunVersion(minimum), "native launch needs a Bun version (bun@x.y.z) in the checkout's packageManager declaration")
  const range = `^${minimum.split("+")[0]}` // Build metadata does not contribute to SemVer precedence.
  // Match the fork's build scripts' caret and default prerelease policy without importing an installed package.
  demand(isBunVersion(actual) && Bun.semver.satisfies(actual, range), `native launch requires Bun ${minimum} or newer within ${range}; found Bun ${actual}`)
  if (!quiet && !notedNewerBun && Bun.semver.order(actual, RELEASE_TESTED_BUN) > 0) {
    notedNewerBun = true
    console.warn(`Interlink: Bun ${actual} is newer than the release-tested Bun ${RELEASE_TESTED_BUN}.`)
  }
}

export async function validateBuild(directory?: string, selected?: LaunchDescription, options?: { quietBunNote?: boolean }): Promise<Build> {
  const launch = selected ?? captureLaunch(await scratchRoot())
  await assertCreatingDriver(launch)
  demand(exactPath(await realpath(process.execPath), await authorityPath(launch.bun)) && Bun.version === launch.bunVersion, "launch must use its recorded canonical Bun executable/version")
  const driver = await authorityPath(launch.driver), root = resolve(dirname(driver), "..", "..", "..")
  demand(exactPath(driver, await authorityPath(join(root, SKILL, "oc-interlink-v2.ts"))), "driver is not in the bundled checkout layout")
  // Only the containing checkout may claim a commit. An archive nested in someone's Git repo is still an archive.
  const hasGit = await lstat(join(root, ".git")).then(() => true, (error: unknown) => {
    if (record(error)?.code === "ENOENT") return false
    throw error
  })
  const git = hasGit ? launch.git : undefined
  const packageDir = await authorityPath(join(root, "packages", "cli")), entry = await authorityPath(join(packageDir, "src", "index.ts"))
  if (directory !== undefined) demand(isAbsolute(directory) && exactPath(await realpath(directory).catch(() => ""), packageDir),
    "--package-dir must match this driver's checkout; invoke the other checkout's own driver")
  for (const file of TRACKED) {
    const full = join(root, file)
    await noRedirect(full)
    demand(await lstat(full).then((item) => item.isFile(), () => false), `source custody: missing/non-regular launch file ${file}`)
  }
  const workspace = record(JSON.parse(await readFile(join(root, "package.json"), "utf8")))
  checkNativeBun(workspace?.packageManager, launch.bunVersion, options?.quietBunNote)
  const manifest = record(JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")))
  demand(manifest?.name === "@opencode/cli", "containing checkout must provide @opencode/cli source")
  const preload = await realpath(join(root, "packages", "tui", "node_modules", "@opentui", "solid", "scripts", "preload.js"))
  const dependencies = await Promise.all([join(root, "node_modules"), join(root, "packages", "tui", "node_modules")]
    .map((path) => authorityPath(path).catch(() => undefined)))
  demand(dependencies.some((path) => path !== undefined && exactWithin(path, preload)),
    "installed native preload escapes the containing checkout; perform the fork's frozen install there")
  demand((await lstat(preload)).isFile(), "installed native preload is not a regular file")
  const source = await workingSource(root, git, launch.gitConfig)
  return { packageDir, entry, preload, ...source }
}
