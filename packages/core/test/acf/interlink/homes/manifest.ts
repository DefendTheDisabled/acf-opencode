// Test-only run bindings. Importing this module creates nothing.
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import path from "node:path"

export type Lane = "ordinary" | "instrumented" | "controller"
/** `copy`: the copied third home's own loopback port, declared only by runs whose plans copy a home. */
export type Ports = { readonly a: number; readonly b: number; readonly model: number; readonly copy?: number }
export type Owner = { readonly session: string; readonly project: string }
/**
 * The native line before K (acf-main-v2 `7871ef6294`, CP-ocp-113 §15.1), for K's downgrade plans only. A run that
 * names it gets a second prepared source, verified clean at exactly this commit like the build under test.
 */
export const preKPin = "7871ef6294977e6c2e3e296a9c7e5f950ac65e52"
export type PreK = { readonly build: string; readonly pin: string }
export type Input = {
  readonly prek?: PreK
  readonly parent: string
  readonly run: string
  readonly owner: Owner
  readonly build: string
  readonly pin: string
  readonly channel: string
  readonly bun: string
  readonly bunSha256: string
  readonly git: string
  readonly excluded: readonly string[]
  readonly systemRoot?: string
  readonly path: readonly string[]
  readonly ports: Ports
  /**
   * The ordinary Windows custody rows only (CP-ocp-115 §9.1; the vault folder per CP-ocp-114 §8.2): the existing
   * folder `ACF\interlink\vault-fixtures` in the user's own account folder, beside the account's real
   * `ACF\interlink\vault`. This run's vault is then its child `cp115-<run>`, on the real safe ancestor chain, instead
   * of the scratch `Vault` beside the homes.
   */
  readonly vaultParent?: string
}

const windows = process.platform === "win32"
const sha = /^[0-9a-f]{64}$/
const component = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/

export function absolute(value: unknown, platform = process.platform): string {
  const win = platform === "win32"
  const flavor = win ? path.win32 : path.posix
  if (
    typeof value !== "string" ||
    !flavor.isAbsolute(value) ||
    /[\x00-\x1f]/.test(value) ||
    (win && !/^[A-Za-z]:[\\/][^:]*$/.test(value))
  )
    throw new Error("Expected an explicit absolute local path")
  const parts = value.slice(flavor.parse(value).root.length).split(win ? /[\\/]/ : "/")
  if (parts.some((part) => part === "." || part === ".." || (win && /[. ]$/.test(part))))
    throw new Error("Ambiguous path component")
  return flavor.normalize(value)
}

export function beneath(parent: string, child: string, platform = process.platform) {
  const flavor = platform === "win32" ? path.win32 : path.posix
  const relative = flavor.relative(absolute(parent, platform), absolute(child, platform))
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${flavor.sep}`) && !flavor.isAbsolute(relative)
}

function equal(left: string, right: string) {
  return path.relative(left, right) === ""
}

function apart(left: string, right: string) {
  return !equal(left, right) && !beneath(left, right) && !beneath(right, left)
}

export function excludedRoots(explicit: readonly string[], env: NodeJS.ProcessEnv) {
  const roots = [
    env.XDG_CONFIG_HOME,
    env.XDG_DATA_HOME,
    env.XDG_STATE_HOME,
    env.XDG_CACHE_HOME,
    env.OPENCODE_CONFIG_DIR,
    env.OPENCODE_TEST_HOME,
    ...(env.OPENCODE_DB && path.isAbsolute(env.OPENCODE_DB) ? [path.dirname(absolute(env.OPENCODE_DB))] : []),
  ]
  return [
    ...new Set([...explicit, ...roots.filter((root): root is string => Boolean(root)).map((root) => absolute(root))]),
  ]
}

export function checkIsolation(inputs: readonly string[], excluded: readonly string[]) {
  if (inputs.some((item) => excluded.some((root) => !apart(item, root))))
    throw new Error("Prepared or writable inputs overlap excluded roots")
}

export function port(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1024 && value <= 65535
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected an object")
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f]/.test(value)) throw new Error("Expected nonempty text")
  return value
}

function paths(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) throw new Error("Expected an explicit path list")
  return value.map((entry: unknown) => absolute(entry))
}

export function parseInput(raw: unknown): Input {
  const value = object(raw)
  const run = text(value.run)
  const owner = object(value.owner)
  const pin = text(value.pin)
  const channel = text(value.channel)
  const bunSha256 = text(value.bunSha256)
  const ports = object(value.ports)
  if (!component.test(run) || !/^[0-9a-f]{40}$/.test(pin) || !sha.test(bunSha256))
    throw new Error("Expected a run name, full source commit and SHA-256 runtime pin")
  if (!component.test(channel)) throw new Error("Expected an explicit source channel")
  if (!port(ports.a) || !port(ports.b) || !port(ports.model) || new Set([ports.a, ports.b, ports.model]).size !== 3)
    throw new Error("Supply three distinct, explicit loopback ports")
  let copy: number | undefined
  if (ports.copy !== undefined) {
    if (!port(ports.copy) || [ports.a, ports.b, ports.model].includes(ports.copy))
      throw new Error("A copy port must be a fourth distinct, explicit loopback port")
    copy = ports.copy
  }
  if (Object.keys(ports).some((key) => !["a", "b", "model", "copy"].includes(key))) throw new Error("Unknown port role")
  const searchPath = paths(value.path)
  if (searchPath.some((dir) => dir.includes(path.delimiter))) throw new Error("Ambiguous OS search path")
  let prek: PreK | undefined
  if (value.prek !== undefined) {
    const declared = object(value.prek)
    if (Object.keys(declared).length !== 2 || declared.pin !== preKPin) throw new Error("Expected exactly K's named pre-K commit")
    prek = { build: absolute(declared.build), pin: preKPin }
  }
  if (value.vaultParent !== undefined && !windows) throw new Error("An account-folder fixture vault is a Windows custody row")
  const vaultParent = value.vaultParent === undefined ? undefined : absolute(value.vaultParent)
  return {
    ...(prek ? { prek } : {}),
    ...(vaultParent === undefined ? {} : { vaultParent }),
    parent: absolute(value.parent),
    run,
    owner: { session: text(owner.session), project: text(owner.project) },
    build: absolute(value.build),
    pin,
    channel,
    bun: absolute(value.bun),
    bunSha256,
    git: absolute(value.git),
    excluded: paths(value.excluded),
    systemRoot: windows ? absolute(value.systemRoot) : undefined,
    path: searchPath,
    ports: { a: ports.a, b: ports.b, model: ports.model, ...(copy === undefined ? {} : { copy }) },
  }
}

export async function entry(pathname: string) {
  return lstat(pathname).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
}

// Do not walk or dereference an alias to discover whether its target is safe. `shared-file`: a regular file whose other
// names the caller checks itself (`canonicalDatabase`).
export async function canonical(value: string, kind: "folder" | "file" | "executable" | "shared-file") {
  const name = absolute(value)
  const root = path.parse(name).root
  let here = root
  for (const part of name.slice(root.length).split(path.sep).filter(Boolean)) {
    here = path.join(here, part)
    if ((await lstat(here)).isSymbolicLink()) throw new Error("Linked path is not a fixture binding")
  }
  const info = await lstat(name)
  // Operators can pin deduplicated read-only tools; that does not permit aliases for a fixture file.
  if (kind === "folder" ? !info.isDirectory() : !info.isFile() || (kind === "file" && info.nlink !== 1))
    throw new Error(`Expected a canonical ${kind}${kind === "file" ? " with one link" : ""}`)
  const result = await realpath(name)
  if (!equal(result, name)) throw new Error("Noncanonical fixture binding")
  return result
}

/**
 * N's DB-path sanity case (CP-ocp-115 H-HELPER-TARGET): a fixture database this run gave exactly one second name of its
 * own, beside it. Only `Homes.nameDatabase` registers one; every other database keeps the one-name binding.
 */
const secondNames = new Map<string, string>()

/**
 * Register `second` as the database's one owned other name: beside it, a distinct name on disk (each spelling resolving
 * to itself, so neither the same path nor a case alias of it), and the same file object with exactly two links.
 */
export async function registerSecondName(database: string, second: string) {
  if (secondNames.has(database) || path.dirname(second) !== path.dirname(database)) throw new Error("Not one owned second name")
  const [first, other] = await Promise.all([realpath(database), realpath(second)])
  if (first !== database || other !== second || first === other) throw new Error("Not two distinct resolved names")
  const [x, y] = await Promise.all([lstat(database, { bigint: true }), lstat(second, { bigint: true })])
  if (!x.isFile() || !y.isFile() || x.dev !== y.dev || x.ino !== y.ino || x.nlink !== 2n || y.nlink !== 2n)
    throw new Error("Not the database's one other name")
  secondNames.set(database, second)
}

export function releaseSecondName(database: string) {
  if (!secondNames.delete(database)) throw new Error("No owned second name for this database")
}

export function secondName(database: string) {
  return secondNames.get(database)
}

/** A fixture database's canonical binding: one name, or exactly the one owned second name beside it and no other. */
export async function canonicalDatabase(file: string) {
  const second = secondNames.get(file)
  if (second === undefined) return canonical(file, "file")
  const [first, other] = await Promise.all([canonical(file, "shared-file"), canonical(second, "shared-file")])
  const [x, y] = await Promise.all([lstat(first, { bigint: true }), lstat(other, { bigint: true })])
  if (first === other || x.dev !== y.dev || x.ino !== y.ino || x.nlink !== 2n || y.nlink !== 2n)
    throw new Error("The fixture database's one owned second name is not intact")
  return first
}

export async function writeNew(file: string, value: unknown) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 })
}

export async function hashFile(file: string) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

export function checkOwner(owner: Owner, expected: Owner) {
  if (owner.session !== expected.session || owner.project !== expected.project)
    throw new Error("Fixture parent belongs to another owner")
}

/** The account fixture-vault folder's last three names, outermost first (CP-ocp-114 8.2): `ACF\interlink\vault-fixtures`. */
export const accountFixtureNames = ["ACF", "interlink", "vault-fixtures"] as const

/**
 * Whether a stored folder name is `name` as the file system compares names. On Windows that ignores case, and
 * whichever program creates `ACF\interlink` first fixes its stored spelling, so `ACF\Interlink` or `acf\interlink` is
 * the same folder; only ASCII case is ignored, so a non-ASCII lookalike (a dotless i, a Kelvin sign) still differs.
 * Elsewhere names match exactly.
 */
export function sameStoredName(stored: string, name: string, win = windows) {
  return win ? /^[\x21-\x7e]+$/.test(stored) && stored.toLowerCase() === name.toLowerCase() : stored === name
}

/** N's read-only parent-folder walk (`network/store.ts` `custody`), injected so this module imports no product code. */
export type CustodyCheck = (target: string) => Promise<{ type: "safe" } | { type: "unsafe"; path: string; problem: string }>

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT"

/**
 * The ordinary custody rows' vault, set up by this program before any run root exists (agents do not reach the
 * account's ACF folder with their own tools; CP-ocp-115 32). The declaration names `<account>\ACF\interlink\vault-fixtures`
 * exactly. `ACF` must already exist as a plain folder; this program never creates it. `interlink`, then
 * `vault-fixtures`, must each be a plain folder or else is created: only after N's `custody` finds that folder's path
 * safe (N resolves a missing path through its existing parent, so each level is walked from the one before it), one
 * level at a time and with no permissions set. N's `custody` must then find this run's vault path safe (`before`).
 * The resolved folder must be the declared one except for the ASCII case of those three names (`sameStoredName`:
 * whichever program created `ACF\interlink` first fixed its spelling), with no link on the chain (`canonical`), apart
 * from `apartFrom` (run parent, source, runtimes) and every excluded root; this run's vault `cp115-<run>` must not
 * exist yet; and N's `custody` must find it safe again in its stored spelling (`after`).
 */
export async function accountFixtureVault(
  declared: string, run: string, apartFrom: readonly string[], excluded: readonly string[], custody: CustodyCheck,
) {
  const typed = absolute(declared)
  const fixtures = typed, interlink = path.dirname(fixtures), acf = path.dirname(interlink)
  if ([acf, interlink, fixtures].some((folder, index) => path.basename(folder) !== accountFixtureNames[index]))
    throw new Error("The account-folder fixture vault goes in ACF\\interlink\\vault-fixtures only")
  checkIsolation([typed], excluded)
  if (!apartFrom.every((other) => apart(typed, other)))
    throw new Error("The fixture vault folder must be apart from the run parent, source and runtimes")
  const plain = async (folder: string) => {
    const info = await lstat(folder).catch((error) => (missing(error) ? undefined : Promise.reject(error)))
    if (info !== undefined && (info.isSymbolicLink() || !info.isDirectory())) throw new Error(`${path.basename(folder)} is not a plain folder`)
    return info !== undefined
  }
  const safe = async (target: string) => {
    const result = await custody(target)
    if (result.type !== "safe") throw new Error(`N finds the vault's folders unsafe: ${result.problem}`)
    return result.type
  }
  if (!(await plain(acf))) throw new Error("The account's ACF folder does not exist")
  // The existing base's whole chain, before anything is created beneath it: no link on any component, stored spelling.
  const base = await canonical(acf, "folder")
  if (path.dirname(base) !== path.dirname(acf) || !sameStoredName(path.basename(base), accountFixtureNames[0]))
    throw new Error("The account's ACF folder resolves elsewhere")
  const created: string[] = []
  for (const folder of [interlink, fixtures]) {
    if (await plain(folder)) continue
    await safe(folder)
    await mkdir(folder)
    created.push(path.basename(folder))
  }
  const before = await safe(path.join(typed, `cp115-${run}`))
  const parent = await canonical(typed, "folder")
  const prefix = (folder: string) => path.dirname(path.dirname(path.dirname(folder)))
  const stored = [path.basename(path.dirname(path.dirname(parent))), path.basename(path.dirname(parent)), path.basename(parent)]
  if (prefix(parent) !== prefix(typed) || !stored.every((name, index) => sameStoredName(name, accountFixtureNames[index])))
    throw new Error("The fixture vault folder resolves elsewhere than ACF\\interlink\\vault-fixtures")
  checkIsolation([parent], excluded)
  const vault = path.join(parent, `cp115-${run}`)
  if (await entry(vault)) throw new Error("This run's fixture vault already exists")
  const after = await safe(vault)
  return { parent, vault, setup: { created, custody: { before, after } } }
}

/** `custody`: N's walk, required exactly when the input names an account-folder vault. */
export async function allocate(input: Input, custody?: CustodyCheck) {
  if (!/^(win32|linux)$/.test(process.platform) || process.arch !== "x64") throw new Error("Unsupported fixture host")
  const excluded = excludedRoots(input.excluded, process.env)
  checkIsolation(
    [input.parent, input.build, input.bun, input.git, ...input.path, ...(input.systemRoot ? [input.systemRoot] : []),
      ...(input.prek ? [input.prek.build] : [])],
    excluded,
  )
  const parent = await canonical(input.parent, "folder")
  for (let current = parent; ; current = path.dirname(current)) {
    if (await entry(path.join(current, ".git"))) throw new Error("Run roots must be outside Git trees")
    if (current === path.dirname(current)) break
  }
  const marker = await canonical(path.join(parent, "owner.json"), "file")
  const owner = object(JSON.parse(await readFile(marker, "utf8")))
  checkOwner({ project: text(owner.project), session: text(owner.session) }, input.owner)
  if (owner.purpose !== "CP-115 two-homes harness" || owner.credentials !== true)
    throw new Error("Parent is not marked for credential-bearing CP-115 fixtures")
  const build = await canonical(input.build, "folder")
  const bun = await canonical(input.bun, "executable")
  const git = await canonical(input.git, "executable")
  if (!apart(parent, build) || !apart(parent, bun) || !apart(parent, git))
    throw new Error("Prepared executables/source and writable root must be separate")
  const prekBuild = input.prek ? await canonical(input.prek.build, "folder") : undefined
  if (prekBuild !== undefined && (!apart(parent, prekBuild) || !apart(build, prekBuild)))
    throw new Error("The pre-K source must be separate from the build under test and the writable root")
  if (!equal(bun, process.execPath)) throw new Error("Invoke the controller using the declared native Bun")
  const magic = Buffer.from(await Bun.file(bun).slice(0, 4).arrayBuffer())
  if (windows ? magic.subarray(0, 2).toString() !== "MZ" : magic.toString("hex") !== "7f454c46")
    throw new Error("Declared Bun does not match the native executable format")
  if (!windows && (await entry("/etc/opencode")))
    throw new Error("System OpenCode configuration is present; fixture isolation not established")
  const root = path.join(parent, input.run)
  if (!beneath(parent, root) || (await entry(root)))
    throw new Error("Run path already exists or would escape its parent")
  // Set up and checked before the run root exists; only `interlink` and `vault-fixtures` may be created there.
  if ((input.vaultParent !== undefined) !== (custody !== undefined)) throw new Error("N's custody walk belongs to the account-folder vault")
  const account = input.vaultParent === undefined || custody === undefined ? undefined
    : await accountFixtureVault(input.vaultParent, input.run, [parent, build, bun, git, ...(prekBuild ? [prekBuild] : [])], excluded, custody)
  const vault = account?.vault ?? path.join(root, "Vault")
  const vaultParent = account?.parent
  const accountVault = account?.setup
  const id = randomUUID()
  await mkdir(root, { mode: 0o700 })
  await writeNew(path.join(root, "owner.json"), {
    ...input.owner,
    run: id,
    purpose: "CP-ocp-115 private test run",
    release: "after evidence promotion, verified exit and owner release",
    credentials: true,
    hold: "retain until reported and released",
  })
  const privateDir = path.join(root, "private")
  const results = path.join(root, "results")
  await mkdir(privateDir, { mode: 0o700 })
  await mkdir(results, { mode: 0o700 })
  const { prek: _declared, vaultParent: _account, ...declared } = input
  const run = { ...declared, excluded, build, bun, git, id, root, privateDir, results, vault,
    ...(vaultParent ? { vaultParent } : {}), ...(accountVault ? { accountVault } : {}) }
  const start = await fingerprint(run)
  if (!start.clean || start.pin !== run.pin || start.runtime !== run.bunSha256)
    throw new Error("Prepared source/runtime does not match the declared clean inputs")
  let prek: (PreK & { readonly start: Fingerprint }) | undefined
  if (prekBuild !== undefined) {
    const verified = await fingerprint({ ...run, build: prekBuild })
    if (!verified.clean || verified.pin !== preKPin || verified.runtime !== run.bunSha256)
      throw new Error("The pre-K source does not match its declared clean commit and runtime")
    prek = { build: prekBuild, pin: preKPin, start: verified }
  }
  return { ...run, start, ...(prek ? { prek } : {}) }
}

export type Run = Awaited<ReturnType<typeof allocate>>
export type Fingerprint = {
  readonly pin: string
  readonly tree: string
  readonly runtime: string
  readonly clean: boolean
}

export async function fingerprint(
  run: Pick<Run, "git" | "path" | "systemRoot" | "root" | "build" | "bun">,
): Promise<Fingerprint> {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync([run.git, "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], {
      cwd: run.build,
      windowsHide: true,
      env: {
        ...systemEnv(run),
        HOME: run.root,
        USERPROFILE: run.root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_REPLACE_OBJECTS: "1",
      },
    })
    if (!result.success) throw new Error("Could not verify prepared Git source")
    return result.stdout.toString().trim()
  }
  if (!equal(absolute(git("rev-parse", "--show-toplevel")), run.build))
    throw new Error("Prepared source is not a Git root")
  return {
    pin: git("rev-parse", "HEAD"),
    tree: git("rev-parse", "HEAD^{tree}"),
    runtime: await hashFile(run.bun),
    clean: git("status", "--porcelain=v1", "--untracked-files=all") === "",
  }
}

export function systemEnv(run: Pick<Input, "path" | "systemRoot">): Record<string, string> {
  return {
    PATH: run.path.join(path.delimiter),
    ...(run.systemRoot ? { SystemRoot: run.systemRoot, WINDIR: run.systemRoot } : {}),
  }
}

export type Roots = ReturnType<typeof homeRoots>

export function homeRoots(parent: string, name: string) {
  if (!component.test(name)) throw new Error("Expected a fixture home name")
  const home = path.join(absolute(parent), name)
  const data = path.join(home, "data", "opencode")
  const state = path.join(home, "state", "opencode")
  const config = path.join(home, "config", "opencode")
  return {
    home,
    data,
    state,
    config,
    cache: path.join(home, "cache"),
    database: path.join(data, "Fixture.db"),
    project: path.join(home, "FixtureProject"),
    tmp: path.join(home, "tmp"),
    work: path.join(home, "work"),
  }
}

export function homeEnv(run: Pick<Input, "path" | "systemRoot"> & { readonly id: string }, roots: Roots) {
  return {
    ...systemEnv(run),
    HOME: roots.home,
    USERPROFILE: roots.home,
    APPDATA: roots.config,
    LOCALAPPDATA: roots.cache,
    ProgramData: path.join(roots.home, "system"),
    ALLUSERSPROFILE: path.join(roots.home, "system"),
    XDG_CONFIG_HOME: path.dirname(roots.config),
    XDG_DATA_HOME: path.dirname(roots.data),
    XDG_STATE_HOME: path.dirname(roots.state),
    XDG_CACHE_HOME: roots.cache,
    XDG_RUNTIME_DIR: roots.tmp,
    TEMP: roots.tmp,
    TMP: roots.tmp,
    TMPDIR: roots.tmp,
    OPENCODE_SYSTEM_TMPDIR: roots.tmp,
    OPENCODE_TEST_TMPDIR: roots.tmp,
    OPENCODE_TEST_HOME: roots.home,
    OPENCODE_CONFIG_DIR: roots.config,
    OPENCODE_DB: roots.database,
    OPENCODE_WORK_DIR: roots.work,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_DISABLE_FFF: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(roots.cache, "transpile"),
    BUN_INSTALL_CACHE_DIR: path.join(roots.cache, "bun"),
    OPENCODE_FIXTURE_RUN: run.id,
  }
}

/** The run's separate user profile for the launcher's environment shape: holds neither a home nor the vault. */
export const profileFolder = (run: Pick<Run, "root">) => path.join(run.root, "Profile")

/**
 * CP-ocp-114 §14.21 H-NO-TEST-HOME: a home's environment as the ACF launcher shapes it (`acf/launcher/launcher.ts`
 * `LAYOUT_NAMES`, `layoutEnv`). The launcher clears `OPENCODE_TEST_HOME` and `OPENCODE_CONFIG_DIR` (among its layout
 * names) and sets XDG config, data, state and cache and `OPENCODE_DB` inside the home, inheriting the user's profile;
 * here that profile is the run's own `Profile` folder, so `os.homedir()` (native's home without the test variable)
 * names neither the home nor the vault, and nothing reaches the real one. The home's own XDG and database values are
 * kept as its fixture environment has them (a renamed data or state folder included). The fixture carrier is told its
 * home only by `OPENCODE_FIXTURE_HOME`, which no product code reads; temporary folders stay the home's own (the
 * controller's ready check reads native's temporary root there), a stated deviation from the launcher, which inherits
 * them.
 */
export function launcherEnv(env: Readonly<Record<string, string>>, home: string, profile: string): Record<string, string> {
  const kept: Record<string, string> = { ...env }
  // Removed, not emptied: native reads `OPENCODE_TEST_HOME ?? os.homedir()` (`util/src/global.ts:19`).
  delete kept.OPENCODE_TEST_HOME
  delete kept.OPENCODE_CONFIG_DIR
  return {
    ...kept,
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
    OPENCODE_FIXTURE_HOME: home,
  }
}

/**
 * Every way `env` departs from the launcher's shape for `home`: the test home or config folder variable present (even
 * empty), the profile not exactly `profile` or holding the home or vault, an XDG folder outside the home, or the
 * database outside its data folder. Empty when it has the shape.
 */
export function launcherShapeProblems(env: Readonly<Record<string, string | undefined>>,
    expected: { readonly home: string; readonly vault: string; readonly profile: string }, platform = process.platform) {
  const { home, vault, profile } = expected
  const inside = (parent: string, child: string | undefined) => child !== undefined && beneath(parent, child, platform)
  const flavor = platform === "win32" ? path.win32 : path.posix
  return [
    ...("OPENCODE_TEST_HOME" in env ? ["OPENCODE_TEST_HOME is set"] : []),
    ...("OPENCODE_CONFIG_DIR" in env ? ["OPENCODE_CONFIG_DIR is set"] : []),
    ...(env.HOME !== profile ? ["HOME is not the run's profile"] : []),
    ...(platform === "win32" && env.USERPROFILE !== profile ? ["USERPROFILE is not the run's profile"] : []),
    ...(inside(profile, home) || profile === home || inside(home, profile) ? ["the profile and the home overlap"] : []),
    ...(inside(profile, vault) || profile === vault ? ["the profile holds the vault"] : []),
    ...(["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const)
      .filter((name) => !inside(home, env[name])).map((name) => `${name} is not inside the home`),
    ...(env.OPENCODE_DB === undefined || env.XDG_DATA_HOME === undefined || !inside(env.XDG_DATA_HOME, env.OPENCODE_DB) ||
      flavor.extname(env.OPENCODE_DB) !== ".db" ? ["OPENCODE_DB is not a database inside the data folder"] : []),
    ...(env.OPENCODE_FIXTURE_HOME !== home ? ["the carrier's home binding is not the home"] : []),
  ]
}
