import { realpathSync, statSync } from "node:fs"
import { lstat, readFile, readdir, readlink, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { type Build, type LaunchDescription, type ViewerRootHints, DRIVER, GIT_PROFILE_PATHS, VIEWER_ROOT_ENVS, assertCreatingDriver, checkoutRoot, isLocalAbsolute,
  noRedirect, pathWithin, samePath, scratchRoot, validateLaunch } from "./state.ts"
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
const PACKAGES = ["packages", "packages/plugins", "packages/console", "packages/stats", "services"]
const APP_DECLARATION = "packages/app/src/custom-elements.d.ts"
const APP_DECLARATION_LINK = "../../ui/src/custom-elements.d.ts"
const NEVER_DESCEND = new Set(["node_modules", ".git"])
const CONFIG = /^(?:package\.json|[tj]sconfig[^/]*\.json|bunfig\.toml)$/i
const LOAD = /\.(?:[cm]?[jt]s|jsx|tsx|jsonc?|node|wasm|css|svg|html|txt|md|sql|ya?ml|ps1)$/i
const repoPath = (root: string, file: string) => process.platform === "win32" ? relative(root, file).replaceAll("\\", "/") : relative(root, file)
const pathKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path

export function requireManagedHost(): void {
  demand(process.platform === "win32" || process.platform === "linux", "Managed scratch requires Windows or Ubuntu 24.04 on WSL2 for this release")
}
function executable(found: string | undefined, name: string): string {
  demand(found && isLocalAbsolute(found), `required local ${name} executable not found on the installed toolchain PATH`)
  return realpathSync.native(found)
}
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
  const git = executable(Bun.which(win ? "git.exe" : "git") ?? undefined, "Git")
  const rg = executable(Bun.which(win ? "rg.exe" : "rg") ?? undefined, "rg")
  const powershell = win ? systemPowerShell() : ""
  const pwsh = win ? optionalPowerShellDirectory([() => Bun.which("pwsh.exe"),
    () => process.env.ProgramFiles && join(process.env.ProgramFiles, "PowerShell", "7", "pwsh.exe")]) : undefined
  const linux = win ? undefined : linuxHost(executable(Bun.which("ss") ?? undefined, "ss"))
  const system = win ? dirname(dirname(dirname(powershell))) : "/usr/bin"
  const dirs = [dirname(bun), dirname(git), dirname(rg), ...(pwsh ? [pwsh] : []),
    ...(win ? [dirname(powershell), system, dirname(system)] : [dirname(linux!.ss), system, "/bin"])]
  const delimiter = win ? ";" : ":"
  demand(dirs.every((dir) => isLocalAbsolute(dir) && !dir.includes(delimiter)), "tool directories cannot be represented by a literal child PATH")
  const gitConfig = Object.fromEntries(Object.entries(GIT_PROFILE_PATHS).flatMap(([key, name]) =>
    process.env[name] === undefined ? [] : [[key, process.env[name]]]))
  return validateLaunch({ version: 1, driver: realpathSync.native(DRIVER), bun, bunVersion: Bun.version, git, powershell,
    path: dirs.filter((dir, index) => dirs.findIndex((other) => samePath(dir, other)) === index).join(delimiter), scratchRoot: scratchParent,
    gitConfig, ...(linux ? { linux } : {}) })
}
// Bun 1.4.4 direct invocation requires --config=<file>; the separated spelling can exit 0 without running the entry.
const configArg = (driver: string) => `--config=${join(dirname(driver), "bunfig.toml")}`
export const bunArgv = (launch: LaunchDescription): string[] => [launch.bun, configArg(launch.driver), "--no-env-file", "--no-install"]
export const nativeArgv = (build: Build, launch: LaunchDescription): string[] =>
  [...bunArgv(launch), "--conditions=browser", "--preload", build.preload, build.entry]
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
    process.execPath, configArg(DRIVER), "--no-env-file", "--no-install", "--conditions=browser",
    "--preload", join(root, "packages", "tui", "node_modules", "@opentui", "solid", "scripts", "preload.js"),
    join(root, "packages", "cli", "src", "index.ts"), directory, "--server", url, "--session", sessionID].map(posixQuote).join(" ")
}

export function gitDiagnostic(stderr: string): string | undefined {
  const lines = stderr.trim().split(/\r?\n/).map((line) => line.trim())
  const line = (lines.find((item) => /^(?:fatal|error):/i.test(item)) || lines[0])?.replace(/[\x00-\x1f\x7f]/g, " ")
  return line && line.length > 240 ? `${line.slice(0, 110)} … ${line.slice(-127)}` : line || undefined
}
export function gitRead(git: string, root: string, args: string[], timeout = 10_000, config?: LaunchDescription["gitConfig"]): string {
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
  const diagnostic = result.exitCode === 0 ? undefined : gitDiagnostic(result.stderr.toString())
  demand(result.exitCode === 0, `${label} ${result.exitCode === null ? `did not finish within ${timeout} ms` : `failed (exit ${result.exitCode})`}${diagnostic ? `: ${diagnostic}` : ""}`)
  return result.stdout.toString()
}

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
/** Filesystem name inventory only; do not descend through installed workspace links or into project data. */
export async function checkCandidates(root: string, git: string, config?: LaunchDescription["gitConfig"]): Promise<{ elapsedMs: number; scanned: string[] }> {
  const start = performance.now()
  const remaining = () => Math.floor(10_000 - (performance.now() - start))
  const tick = () => demand(remaining() > 0, "source custody: candidate walk/tracked comparison exceeded 10 seconds")
  const trackedScope = new Set<string>([SKILL, ...TRACKED])
  const candidate = new Map<string, string>()
  const add = (directory: string, name: string) => {
    const rel = repoPath(root, join(directory, name))
    const key = pathKey(rel)
    demand(!candidate.has(key) || candidate.get(key) === rel, `source custody: ambiguous source path ${rel}`)
    candidate.set(key, rel)
  }
  const checkDirectory = async (file: string, optional: boolean) => {
    const type = await lstat(file).catch((error: unknown) => {
      if (optional && record(error)?.code === "ENOENT") return undefined
      throw error
    })
    if (!type) return false
    demand(type.isDirectory() && !type.isSymbolicLink() && samePath(file, await realpath(file)), `source custody: redirected or non-directory source path ${repoPath(root, file)}`)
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
        if (CONFIG.test(item.name) || LOAD.test(item.name)) {
          demand(item.isFile(), `source custody: unreadable/non-regular load candidate ${rel}`)
          add(current, item.name)
        }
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
      place = "tracked comparison"; tick()
      const paths = gitRead(git, root, ["ls-files", "--cached", "-z", "--", ...trackedScope], remaining(), config).split("\0").filter(Boolean)
      const tracked = new Map<string, string>()
      for (const path of paths) {
        const key = pathKey(path)
        demand(!tracked.has(key) || tracked.get(key) === path, `source custody: ambiguous tracked path ${path}`)
        tracked.set(key, path)
      }
      for (const [key, path] of candidate) demand(tracked.has(key), `source custody: untracked load candidate ${path}`)
      tick()
      return { elapsedMs: performance.now() - start, scanned: [...trackedScope] }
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
  const launch = selected ?? captureLaunch(scratchRoot())
  assertCreatingDriver(launch)
  demand(samePath(await realpath(process.execPath), launch.bun) && Bun.version === launch.bunVersion, "launch must use its recorded canonical Bun executable/version")
  const root = resolve(dirname(launch.driver), "..", "..", "..")
  demand(samePath(launch.driver, join(root, SKILL, "oc-interlink-v2.ts")), "driver is not in the bundled checkout layout")
  demand(samePath(gitRead(launch.git, root, ["rev-parse", "--show-toplevel"], 10_000, launch.gitConfig).trim(), root), "driver is not in its own checkout")
  const packageDir = join(root, "packages", "cli"), entry = join(packageDir, "src", "index.ts")
  if (directory !== undefined) demand(isAbsolute(directory) && samePath(await realpath(directory).catch(() => ""), packageDir),
    "--package-dir must match this driver's checkout; invoke the other checkout's own driver")
  const commit = cleanCommit(root, launch.git, launch.gitConfig)
  gitRead(launch.git, root, ["ls-files", "--error-unmatch", "--", ...TRACKED], 10_000, launch.gitConfig)
  for (const file of TRACKED) {
    const full = join(root, file)
    await noRedirect(full)
    demand((await lstat(full)).isFile(), `source custody: missing/non-regular tracked file ${file}`)
  }
  const workspace = record(JSON.parse(await readFile(join(root, "package.json"), "utf8")))
  checkNativeBun(workspace?.packageManager, launch.bunVersion, options?.quietBunNote)
  const manifest = record(JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")))
  demand(manifest?.name === "@opencode/cli", "containing checkout must provide @opencode/cli source")
  const preload = await realpath(join(root, "packages", "tui", "node_modules", "@opentui", "solid", "scripts", "preload.js"))
  demand(pathWithin(join(root, "node_modules"), preload) || pathWithin(join(root, "packages", "tui", "node_modules"), preload),
    "installed native preload escapes the containing checkout; perform the fork's frozen install there")
  demand((await lstat(preload)).isFile(), "installed native preload is not a regular file")
  await checkCandidates(root, launch.git, launch.gitConfig)
  return { packageDir, entry, preload, commit }
}
