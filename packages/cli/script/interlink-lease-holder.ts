// CP-ocp-115: the L-75 lease holder's command (CP-ocp-114 2.2a). Explicit test command, not an OpenCode command or CI
// hook. It prepares one CP-115 run manifest for `core/test/acf/interlink/homes/lease-holder.ts` and runs that
// controller in a cleared environment, hidden, passing its exit code through. Windows only, Bun 1.4.4, from a clean
// checkout whose product source equals the named product pin.
//
//   bun --no-env-file --no-install <build>\packages\cli\script\interlink-lease-holder.ts
//     --parent <folder> --run lease-holder-<name> --port <loopback port> --project <project>
//     --exclude <folder> [--exclude <folder>]... [--product-pin <full commit>] [--hold-seconds=N] [--teardown-seconds=N]
//
// Everything is checked before anything is written (`checkParent`): `--parent` is a fully qualified local folder whose
// every existing component is a plain folder (no junction, link or file), outside any Git tree, apart from the build,
// Bun and Git and from every excluded folder. Only `--parent` itself may be missing; it is then made and marked
// (`owner.json`) for the calling session (`OPENCODE_SESSION_ID`) and `--project`. An existing `--parent` must already be
// marked for exactly that session and project, with purpose "CP-115 two-homes harness" and credentials true; another
// owner's parent is refused, not borrowed. The excluded folders are each `--exclude` (name every home that must stay
// untouched: the daily home and the standing test home, each an existing folder; one `--exclude` is not proof both were
// named, which is the driver's duty) plus the caller's own OpenCode home as its environment names it, each compared as
// spelled and as it physically resolves. `--port` is A's service port; the next two ports complete the run's three. The run root is `<parent>\<run>`;
// its signal files are described in `lease-holder.ts`. A driver waits for `lease-held.json` or the process's exit,
// whichever is first, and treats an exit without it as a failed setup (its `result.json`, if any, says why).
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { copyFile, lstat, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import path from "node:path"

export const defaultProductPin = "e33b0d97a91e0ef1f7b3fb0220749e9d9c15db78"
export const parentPurpose = "CP-115 two-homes harness"
const win = path.win32

export type Options = {
  readonly parent: string
  readonly run: string
  readonly port: number
  readonly project: string
  readonly productPin: string
  readonly limits: readonly string[]
  readonly exclude: readonly string[]
}

/** A fully qualified local folder, spelled once: `X:\a\b`, normalized, no `.`/`..`, no trailing dot or space, not a drive root. */
export function qualified(value: string, label: string) {
  const parts = value.slice(3).split("\\")
  if (!/^[A-Za-z]:\\[^:]*$/.test(value) || /[\x00-\x1f]/.test(value) || win.normalize(value) !== value ||
    parts.some((part) => part === "" || part === "." || part === ".." || /[. ]$/.test(part)))
    throw new Error(`${label} must be a fully qualified local folder`)
  return value
}

/** Whether `child` is `parent` or inside it (Windows spelling rules: case-insensitive). */
export function within(parent: string, child: string) {
  const relative = win.relative(parent, child)
  return relative === "" || (relative !== ".." && !relative.startsWith("..\\") && !win.isAbsolute(relative))
}

const overlap = (left: string, right: string) => within(left, right) || within(right, left)

/** The command's options, strictly: each once, absolute paths, a lease-holder run name, a project and a port with two after it. */
export function parseOptions(args: readonly string[]): Options {
  const values = new Map<string, string>()
  const limits: string[] = []
  const exclude: string[] = []
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!
    if (/^--(hold|teardown)-seconds=/.test(arg)) {
      limits.push(arg)
      continue
    }
    if (arg === "--exclude") {
      const value = args[++at]
      if (value === undefined) throw new Error("--exclude needs a folder")
      exclude.push(qualified(value, "--exclude"))
      continue
    }
    if (!["--parent", "--run", "--port", "--project", "--product-pin"].includes(arg) || values.has(arg))
      throw new Error(`Unknown or repeated option: ${arg}`)
    const value = args[++at]
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`)
    values.set(arg, value)
  }
  const parent = qualified(values.get("--parent") ?? "", "--parent")
  const run = values.get("--run")
  const port = Number(values.get("--port"))
  if (!run || !/^lease-holder-[a-z0-9-]{1,40}$/.test(run)) throw new Error("--run must be lease-holder-<lowercase name>")
  if (!Number.isInteger(port) || port < 1024 || port > 65533) throw new Error("--port must be a loopback port from 1024 to 65533")
  const productPin = values.get("--product-pin") ?? defaultProductPin
  if (!/^[0-9a-f]{40}$/.test(productPin)) throw new Error("--product-pin must be a full commit")
  const project = values.get("--project")
  if (!project || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(project)) throw new Error("--project must name the calling project")
  if (!exclude.length) throw new Error("Name at least one --exclude folder: every home that must stay untouched")
  return { parent, run, port, project, productPin, limits, exclude }
}

/**
 * The folders no fixture input may overlap: each `--exclude`, plus the caller's own OpenCode home as its environment
 * names it (the XDG roots, the home above the config root, the config folder, the test home and the database's folder).
 * The environment is a hint, not a census: the caller names the homes it does not establish.
 */
export function excludedFolders(env: Readonly<Record<string, string | undefined>>, explicit: readonly string[]) {
  const absolute = (value: string | undefined) => (value && win.isAbsolute(value) ? win.normalize(value) : undefined)
  const named = [
    env.XDG_CONFIG_HOME === undefined ? undefined : win.dirname(env.XDG_CONFIG_HOME),
    env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.OPENCODE_CONFIG_DIR, env.OPENCODE_TEST_HOME,
    env.OPENCODE_DB === undefined ? undefined : win.dirname(env.OPENCODE_DB),
  ].map(absolute)
  return [...new Set([...named, ...explicit].filter((item): item is string => item !== undefined))]
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT"
const info = (item: string) => lstat(item).catch((error) => (missing(error) ? undefined : Promise.reject(error)))

/** Each named `--exclude` must be an existing folder (possibly reached through a junction), so its physical path is known. */
export async function existingFolders(folders: readonly string[]) {
  for (const folder of folders) {
    const found = await stat(folder).catch((error) => (missing(error) ? undefined : Promise.reject(error)))
    if (!found?.isDirectory()) throw new Error(`--exclude must name an existing folder: ${folder}`)
  }
}

/**
 * Each folder as spelled and, where it exists, as it physically resolves: a home named through a junction or another
 * spelling is protected at the folder it is. A folder that does not exist keeps its spelling only.
 */
export async function physicalFolders(folders: readonly string[]) {
  const out = new Set<string>()
  for (const folder of folders) {
    out.add(win.normalize(folder))
    if (await info(folder)) out.add(win.normalize(await realpath(folder)))
  }
  return [...out]
}

export type ParentCheck = {
  readonly parent: string
  readonly exists: boolean
  readonly marker: string
  readonly owner: { readonly session: string; readonly project: string }
}

/**
 * Every check on the run's parent, with no effect: the shape of the path, its separation from the excluded folders and
 * the build/runtimes, each existing component a plain folder up from the drive root with only the parent itself allowed
 * missing, the deepest existing one in its stored spelling, no `.git` on the chain, and, for an existing parent, a plain
 * one-name marker for exactly this owner and nothing yet at this run's names.
 */
export async function checkParent(input: {
  readonly parent: string
  readonly run: string
  readonly session: string | undefined
  readonly project: string
  readonly excluded: readonly string[]
  readonly apartFrom: readonly string[]
}): Promise<ParentCheck> {
  const parent = qualified(input.parent, "--parent")
  if (!input.session || !/^ses_[A-Za-z0-9]+$/.test(input.session)) throw new Error("The calling session (OPENCODE_SESSION_ID) is required")
  const owner = { session: input.session, project: input.project }
  // Compared physically: the parent's chain is proved link-free below, and each excluded folder and runtime is taken
  // both as spelled and as it resolves.
  if ((await physicalFolders(input.excluded)).some((root) => overlap(parent, root))) throw new Error("--parent overlaps an excluded folder")
  if ((await physicalFolders(input.apartFrom)).some((other) => overlap(parent, other))) throw new Error("--parent overlaps the build or a runtime")
  const root = win.parse(parent).root
  let here = root
  let deepest = root
  let exists = true
  const parts = parent.slice(root.length).split("\\")
  for (const [index, part] of parts.entries()) {
    here = win.join(here, part)
    const found = await info(here)
    if (found === undefined) {
      if (index !== parts.length - 1) throw new Error("--parent's own parent folder must exist")
      exists = false
      break
    }
    if (found.isSymbolicLink() || !found.isDirectory()) throw new Error(`Not a plain folder on --parent's chain: ${here}`)
    deepest = here
  }
  if (win.relative(await realpath(deepest), deepest) !== "") throw new Error("--parent's chain resolves elsewhere")
  for (let current = deepest; ; current = win.dirname(current)) {
    if (await info(win.join(current, ".git"))) throw new Error("--parent must be outside Git trees")
    if (current === win.dirname(current)) break
  }
  const marker = win.join(parent, "owner.json")
  if (exists) {
    const found = await info(marker)
    if (!found || found.isSymbolicLink() || !found.isFile() || found.nlink !== 1)
      throw new Error("--parent's owner.json must be a plain file with one name")
    if (win.relative(await realpath(marker), marker) !== "") throw new Error("--parent's owner.json resolves elsewhere")
    const recorded = JSON.parse(await readFile(marker, "utf8")) as Record<string, unknown>
    if (recorded.session !== owner.session || recorded.project !== owner.project)
      throw new Error("--parent belongs to another session or project; use a parent of your own")
    if (recorded.purpose !== parentPurpose || recorded.credentials !== true)
      throw new Error(`--parent's owner.json must name purpose "${parentPurpose}" and credentials true`)
    for (const name of [input.run, `${input.run}-launcher`, `Fixture${input.run}-input.json`])
      if (await info(win.join(parent, name))) throw new Error(`This run's ${name} already exists in --parent`)
  }
  return { parent, exists, marker, owner }
}

/** The effects, after `checkParent` passed: the parent and its marker when missing, then the run's envelope and its marker. */
export async function prepareParent(checked: ParentCheck, run: string) {
  if (!checked.exists) {
    await mkdir(checked.parent, { mode: 0o700 })
    const marker = { ...checked.owner, purpose: parentPurpose,
      release: "after the L-75 lease-holder runs are reported and released", credentials: true }
    await writeFile(checked.marker, `${JSON.stringify(marker, null, 1)}\n`, { flag: "wx", mode: 0o600 })
  }
  const envelope = win.join(checked.parent, `${run}-launcher`)
  await mkdir(envelope, { mode: 0o700 })
  await copyFile(checked.marker, win.join(envelope, "owner.json"), constants.COPYFILE_EXCL)
  return { envelope, manifest: win.join(checked.parent, `Fixture${run}-input.json`) }
}

function git(executable: string, build: string, ...args: string[]) {
  const result = Bun.spawnSync([executable, "-C", build, ...args], { stdout: "pipe", stderr: "pipe", windowsHide: true })
  return { code: result.exitCode, out: result.stdout.toString().trim() }
}

async function main(args: readonly string[]) {
  if (process.platform !== "win32") throw new Error("The lease holder is Windows' (the daily launcher's L-75 test)")
  if (Bun.version !== "1.4.4") throw new Error(`Run on Bun 1.4.4, not ${Bun.version}`)
  const options = parseOptions(args)
  const build = path.resolve(import.meta.dir, "..", "..", "..")
  const gitPath = Bun.which("git")
  const systemRoot = process.env.SystemRoot
  if (!gitPath || !path.isAbsolute(gitPath) || !systemRoot) throw new Error("git and SystemRoot must be found")
  const pin = git(gitPath, build, "rev-parse", "HEAD")
  if (pin.code !== 0 || !/^[0-9a-f]{40}$/.test(pin.out)) throw new Error("The build is not a Git checkout")
  if (git(gitPath, build, "status", "--porcelain=v1", "--untracked-files=all").out !== "") throw new Error("The build is not clean")
  if (git(gitPath, build, "diff", "--quiet", options.productPin, pin.out, "--", ":(glob)packages/*/src/**").code !== 0)
    throw new Error(`The build's product source is not ${options.productPin}`)
  const local = process.env.LOCALAPPDATA
  if (!local || !win.isAbsolute(local) || !/\\AppData\\Local$/i.test(local)) throw new Error("LOCALAPPDATA is not an account's AppData\\Local")
  await existingFolders(options.exclude)
  // Resolved here and carried in the manifest, so every later check (the controller's isolation and the vault setup's)
  // compares against each excluded folder as spelled and as it physically is.
  const excluded = await physicalFolders(excludedFolders(process.env, options.exclude))
  const checked = await checkParent({ parent: options.parent, run: options.run, session: process.env.OPENCODE_SESSION_ID,
    project: options.project, excluded, apartFrom: [build, path.dirname(process.execPath), path.dirname(gitPath)] })
  const bunSha256 = createHash("sha256").update(await readFile(process.execPath)).digest("hex")
  const { envelope, manifest } = await prepareParent(checked, options.run)
  const paths = [path.join(systemRoot, "System32"), systemRoot, path.dirname(gitPath)]
  await writeFile(manifest, `${JSON.stringify({
    parent: checked.parent, run: options.run, owner: checked.owner, build, pin: pin.out,
    channel: "local", bun: process.execPath, bunSha256, git: gitPath, excluded, systemRoot, path: paths,
    ports: { a: options.port, b: options.port + 1, model: options.port + 2 },
    vaultParent: path.join(local, "ACF", "interlink", "vault-fixtures"),
  }, null, 1)}\n`, { flag: "wx", mode: 0o600 })
  const controller = path.join(build, "packages", "core", "test", "acf", "interlink", "homes", "lease-holder.ts")
  const env: Record<string, string> = { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: paths.join(";") }
  for (const name of ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "ProgramData", "OPENCODE_TEST_TMPDIR", "OPENCODE_SYSTEM_TMPDIR"])
    env[name] = envelope
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", controller, manifest, ...options.limits], {
    cwd: import.meta.dir, env, stdin: "ignore", stdout: "inherit", stderr: "inherit", windowsHide: true,
  })
  return child.exited
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  }
}
