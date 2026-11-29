// CP-ocp-115: the L-75 lease holder's command (CP-ocp-114 2.2a). Explicit test command, not an OpenCode command or CI
// hook. It prepares one CP-115 run manifest for `core/test/acf/interlink/homes/lease-holder.ts` and runs that
// controller in a cleared environment, hidden, passing its exit code through. Windows only, Bun 1.4.4, from a clean
// checkout whose product source equals the named product pin.
//
//   bun --no-env-file --no-install <build>\packages\cli\script\interlink-lease-holder.ts
//     --parent <absolute folder> --run lease-holder-<name> --port <loopback port>
//     [--project <project>] [--product-pin <full commit>] [--exclude <folder>]... [--hold-seconds=N] [--teardown-seconds=N]
//
// No fixture input may overlap the caller's own OpenCode home as its environment names it, nor any `--exclude` folder
// (name every other home that must stay untouched, a standing test home for one).
// The parent folder holds this program's run roots. It must be outside every Git tree and marked for credential-bearing
// CP-115 fixtures (`owner.json` with purpose "CP-115 two-homes harness" and credentials true); when it does not exist,
// it is made and marked for the calling session (`OPENCODE_SESSION_ID`) and `--project`. `--port` is A's service port;
// the next two ports complete the run's three. The run root is `<parent>\<run>`; its signal files are described in
// `lease-holder.ts`.
import { createHash } from "node:crypto"
import { copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

export const defaultProductPin = "e33b0d97a91e0ef1f7b3fb0220749e9d9c15db78"
export const parentPurpose = "CP-115 two-homes harness"

/**
 * The folders no fixture input may overlap: the caller's own OpenCode home as its environment names it (the XDG roots,
 * the home above the config root, the config folder and the database's folder), and each `--exclude` folder.
 */
export function excludedFolders(env: Readonly<Record<string, string | undefined>>, explicit: readonly string[]) {
  const absolute = (value: string | undefined) => (value && path.win32.isAbsolute(value) ? path.win32.normalize(value) : undefined)
  const named = [
    env.XDG_CONFIG_HOME === undefined ? undefined : path.win32.dirname(env.XDG_CONFIG_HOME),
    env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.OPENCODE_CONFIG_DIR,
    env.OPENCODE_DB === undefined ? undefined : path.win32.dirname(env.OPENCODE_DB),
  ].map(absolute)
  return [...new Set([...named, ...explicit].filter((item): item is string => item !== undefined))]
}

export type Options = {
  readonly parent: string
  readonly run: string
  readonly port: number
  readonly project?: string
  readonly productPin: string
  readonly limits: readonly string[]
  readonly exclude: readonly string[]
}

const normalizedAbsolute = (value: string) =>
  path.win32.isAbsolute(value) && path.win32.normalize(value) === value && !value.endsWith("\\")

/** The command's options, strictly: each once, absolute paths, a lease-holder run name and three free port numbers. */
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
      if (value === undefined || !normalizedAbsolute(value)) throw new Error("--exclude needs a normalized absolute folder")
      exclude.push(value)
      continue
    }
    if (!["--parent", "--run", "--port", "--project", "--product-pin"].includes(arg) || values.has(arg))
      throw new Error(`Unknown or repeated option: ${arg}`)
    const value = args[++at]
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`)
    values.set(arg, value)
  }
  const parent = values.get("--parent")
  const run = values.get("--run")
  const port = Number(values.get("--port"))
  if (!parent || !normalizedAbsolute(parent)) throw new Error("--parent must be a normalized absolute folder")
  if (!run || !/^lease-holder-[a-z0-9-]{1,40}$/.test(run)) throw new Error("--run must be lease-holder-<lowercase name>")
  if (!Number.isInteger(port) || port < 1024 || port > 65533) throw new Error("--port must be a loopback port from 1024 to 65533")
  const productPin = values.get("--product-pin") ?? defaultProductPin
  if (!/^[0-9a-f]{40}$/.test(productPin)) throw new Error("--product-pin must be a full commit")
  const project = values.get("--project")
  if (project !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(project)) throw new Error("--project must be a project name")
  return { parent, run, port, productPin, limits, exclude, ...(project ? { project } : {}) }
}

/** The parent's marker: an existing one must already mark it for CP-115 fixtures; a new parent is marked for the caller. */
export async function markedParent(parent: string, session: string | undefined, project: string | undefined) {
  const marker = path.join(parent, "owner.json")
  const found = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (found === undefined) {
    if (!session || !/^ses_[A-Za-z0-9]+$/.test(session) || !project)
      throw new Error("A new --parent needs the calling session (OPENCODE_SESSION_ID) and --project for its owner.json")
    await mkdir(parent, { mode: 0o700 })
    const owner = { session, project, purpose: parentPurpose, release: "after the L-75 lease-holder runs are reported and released",
      credentials: true }
    await writeFile(marker, `${JSON.stringify(owner, null, 1)}\n`, { flag: "wx", mode: 0o600 })
    return owner
  }
  if (!found.isDirectory() || found.isSymbolicLink()) throw new Error("--parent is not a plain folder")
  const owner = JSON.parse(await readFile(marker, "utf8")) as Record<string, unknown>
  if (owner.purpose !== parentPurpose || owner.credentials !== true || typeof owner.session !== "string" ||
      typeof owner.project !== "string")
    throw new Error(`--parent's owner.json must name its session and project, purpose "${parentPurpose}" and credentials true`)
  return owner as { session: string; project: string }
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
  if (!local || !path.win32.isAbsolute(local) || !/\\AppData\\Local$/i.test(local)) throw new Error("LOCALAPPDATA is not an account's AppData\\Local")
  const owner = await markedParent(options.parent, process.env.OPENCODE_SESSION_ID, options.project)
  const manifest = path.join(options.parent, `Fixture${options.run}-input.json`)
  const envelope = path.join(options.parent, `${options.run}-launcher`)
  const bunSha256 = createHash("sha256").update(await readFile(process.execPath)).digest("hex")
  await mkdir(envelope, { mode: 0o700 })
  await copyFile(path.join(options.parent, "owner.json"), path.join(envelope, "owner.json"))
  const paths = [path.join(systemRoot, "System32"), systemRoot, path.dirname(gitPath)]
  await writeFile(manifest, `${JSON.stringify({
    parent: options.parent, run: options.run, owner: { session: owner.session, project: owner.project }, build, pin: pin.out,
    channel: "local", bun: process.execPath, bunSha256, git: gitPath, excluded: excludedFolders(process.env, options.exclude),
    systemRoot, path: paths,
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
