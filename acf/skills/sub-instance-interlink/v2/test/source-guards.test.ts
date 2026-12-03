import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { captureLaunch, checkCandidates, checkNativeBun, cleanCommit, gitDiagnostic, gitRead, linuxAttachRecipe, optionalPowerShellDirectory, samePendingBuild, workingSource } from "../source.ts"
import { assertFreshHome, assertOwnedLocation, assertTestPaths, acquireLock, atomicJson, authorityPath, ensureStateRoot, noRedirect, pathWithin, releaseLock, requireStateRoot, sameNativePath, samePath,
  DRIVER, SCRATCH_ROOT_ENV, STATE_ROOT_ENV, TEST_MODE_ENV, TEST_ROOT_ENV, VIEWER_ROOT_ENVS, scratchHome, validateLaunch, viewerRootHints } from "../state.ts"
import { TEST_ROOT, fixtureLaunch, fixtureScope } from "./fixtures.ts"

const scope = fixtureScope("source")
beforeAll(scope.setup)
afterAll(scope.restore)
const owned: string[] = []
async function temp(parent = scope.root): Promise<string> {
  const prefix = join(parent, "g-")
  await assertTestPaths([prefix])
  const result = await mkdtemp(prefix)
  owned.push(result)
  return result
}
afterEach(async () => { for (const root of owned.splice(0)) { await noRedirect(root); await rm(root, { recursive: true }) } })

const caseProof = process.platform === "linux" || (process.platform === "win32" && process.env.OPENCODE_INTERLINK_V2_TEST_CASE_TWINS === "1")
const ordinarySpelling = (path: string) => process.platform === "win32" ? path.replace(/^[A-Z]:/, (drive) => drive.toLowerCase()) : `${dirname(path)}/./${path.split("/").at(-1)}`

test.skipIf(!caseProof)("case twins: owned DB and configuration stay in the same physical home", async () => {
  const parent = await temp(scope.scratch), home = join(parent, "Work"), twin = join(parent, "work"), prior = process.env[SCRATCH_ROOT_ENV]
  await mkdir(join(home, ".claude", "skills"), { recursive: true, mode: 0o700 })
  await mkdir(join(twin, ".claude", "skills"), { recursive: true, mode: 0o700 })
  await mkdir(join(home, "data"), { mode: 0o700 }); await mkdir(join(twin, "data"), { mode: 0o700 })
  const marker = join(home, "test-root-owner.json"), normal = join(home, "data", "uncreated.db"), other = join(twin, "data", "uncreated.db")
  const write = (database: string) => writeFile(marker, JSON.stringify({ owner: "fixture", purpose: "path contrast", retention: "suite", credential_free: true, database }))
  process.env[SCRATCH_ROOT_ENV] = parent
  try {
    expect(await realpath(home)).not.toBe(await realpath(twin))
    await write(ordinarySpelling(normal))
    await expect(scratchHome(ordinarySpelling(home), normal)).resolves.toEqual({ home, database: normal })
    await expect(assertOwnedLocation(ordinarySpelling(home), home)).resolves.toBeUndefined()
    await expect(assertOwnedLocation(home, twin)).rejects.toThrow(join(twin, ".claude", "skills"))
    await write(other)
    await expect(scratchHome(home, other)).rejects.toThrow("absolute contained database")
    await expect(lstat(other)).rejects.toHaveProperty("code", "ENOENT")
    await expect(lstat(normal)).rejects.toHaveProperty("code", "ENOENT")
    const pair = join(parent, "Link"), actual = join(parent, "link")
    await mkdir(actual)
    await symlink(actual, pair, process.platform === "win32" ? "junction" : "dir")
    await expect(authorityPath(ordinarySpelling(actual))).resolves.toBe(actual)
    await expect(noRedirect(join(pair, "not-created"))).rejects.toThrow("symlink/reparse redirect")
  } finally { process.env[SCRATCH_ROOT_ENV] = prior }
})

test.skipIf(!caseProof)("case twins: a lock and control marker cannot authorize a distinct namespace", async () => {
  const base = await temp(), control = join(base, "Ctrl"), twin = join(base, "ctrl"), previous = process.env[STATE_ROOT_ENV]
  process.env[STATE_ROOT_ENV] = control
  try {
    await ensureStateRoot()
    await mkdir(twin, { mode: 0o700 })
    await copyFile(join(control, "test-root-owner.json"), join(twin, "test-root-owner.json"))
    await expect(requireStateRoot(ordinarySpelling(control))).resolves.toBeUndefined()
    await expect(requireStateRoot(twin)).rejects.toThrow("public control root differs")
    const lock = await acquireLock(ordinarySpelling(control), "case-authority",
      { expectedInstanceId: null, expectedGeneration: null, expectedTransitionVersion: null }, { writerStartMs: 1 })
    try {
      const allowed = join(control, "publication.json"), other = join(twin, "publication.json")
      await atomicJson(lock, ordinarySpelling(allowed), { fixture: 1 }, (value) => value)
      expect(JSON.parse(await readFile(allowed, "utf8"))).toEqual({ fixture: 1 })
      await expect(atomicJson(lock, other, { fixture: 2 }, (value) => value)).rejects.toThrow("exact lock directory")
      await expect(lstat(other)).rejects.toHaveProperty("code", "ENOENT")
    } finally { await releaseLock(lock) }
  } finally { process.env[STATE_ROOT_ENV] = previous }
})

test.skipIf(!caseProof)("case twins: the creating driver, package and executable cannot be substituted", async () => {
  const base = await temp(), checkout = join(base, "Source"), other = join(base, "source"), prefix = "acf/skills/sub-instance-interlink"
  const skill = join(checkout, prefix), driver = join(skill, "oc-interlink-v2.ts"), foreign = join(other, prefix, "oc-interlink-v2.ts")
  const modules = ["watch-window.ts", ...["source", "state", "wire", "windows", "linux"].map((name) => `v2/${name}.ts`)]
  const originals = fileURLToPath(new URL("../../", import.meta.url))
  const put = async (file: string, body: string) => { await mkdir(dirname(file), { recursive: true }); await writeFile(file, body) }
  for (const file of modules) {
    await mkdir(dirname(join(skill, file)), { recursive: true })
    await copyFile(join(originals, file), join(skill, file))
  }
  for (const name of ["oc-interlink-v2.ts", "bunfig.toml", ...["collector", "diagnostics", "lifecycle", "query", "target", "watch", "work-dir"].map((x) => `v2/${x}.ts`),
    "v2/launch/attach-watch.ps1", "v2/launch/process-proof.ps1"]) await put(join(skill, name), "// Path evidence only; never executed\n")
  await put(foreign, "// Distinct driver, never executed\n")
  const pkg = join(checkout, "packages", "cli"), foreignPkg = join(checkout, "packages", "CLI")
  await put(join(checkout, "package.json"), JSON.stringify({ packageManager: `bun@${Bun.version}` }))
  await put(join(pkg, "package.json"), JSON.stringify({ name: "@opencode/cli" }))
  await put(join(pkg, "src", "index.ts"), "// Never executes\n")
  await put(join(foreignPkg, "identity"), "distinct package\n")
  await put(join(checkout, "packages", "tui", "node_modules", "@opentui", "solid", "scripts", "preload.js"), "// Never preloads\n")
  const module = await import(pathToFileURL(join(skill, "v2", "source.ts")).href) as typeof import("../source.ts")
  const launch = { ...fixtureLaunch(scope.scratch), driver: ordinarySpelling(driver), bun: ordinarySpelling(await realpath(process.execPath)) }
  await expect(module.assertCreatingDriver(launch)).resolves.toBeUndefined()
  await expect(module.assertCreatingDriver({ ...launch, driver: foreign })).rejects.toThrow("belongs to its creating driver")
  await expect(module.validateBuild(ordinarySpelling(pkg), launch)).resolves.toMatchObject({ packageDir: pkg, source: { state: "no-git" } })
  await expect(module.validateBuild(foreignPkg, launch)).rejects.toThrow("--package-dir must match")
  expect(sameNativePath(driver, ordinarySpelling(driver))).toBe(true)
  expect(sameNativePath(driver, foreign)).toBe(false)
})

test("the checkout declares the compatibility floor, not the release-tested advisory baseline", () => {
  expect(() => checkNativeBun("bun@1.4.4", "1.4.3", true)).toThrow("requires Bun 1.4.4 or newer within ^1.4.4; found Bun 1.4.3")
  checkNativeBun("bun@1.4.4", "1.4.5", true)
  expect(() => checkNativeBun("bun@1.5.3", "1.4.4", true)).toThrow("requires Bun 1.5.3 or newer within ^1.5.3")
  checkNativeBun("bun@1.5.3", "1.5.4", true)
  expect(() => checkNativeBun("bun@1.4.4", "2.0.0", true)).toThrow("within ^1.4.4; found Bun 2.0.0")
  checkNativeBun("bun@1.4.4", "1.4.4", true)
  checkNativeBun("bun@1.4.4", "1.4.10", true)
  checkNativeBun("bun@1.4.4", "1.14.0", true)
  for (const malformed of [undefined, "npm@1.4.4", "bun@", "bun@01.4.4", "bun@1.4.4-01", "bun@1.4.4 || 2"]) {
    expect(() => checkNativeBun(malformed, "1.4.4", true)).toThrow("packageManager declaration")
  }
})

test("Bun prereleases follow upstream's default caret semantics, without a canary override", () => {
  expect(() => checkNativeBun("bun@1.4.4", "1.4.5-canary.2", true)).toThrow("within ^1.4.4")
  checkNativeBun("bun@1.4.5-canary.1", "1.4.5-canary.2", true)
  checkNativeBun("bun@1.4.5-canary.1", "1.4.5", true)
  expect(() => checkNativeBun("bun@1.4.5-canary.1", "1.4.6-canary.1", true)).toThrow("within ^1.4.5-canary.1")
  checkNativeBun("bun@1.4.4", "1.4.4+build.2", true)
  expect(() => checkNativeBun("bun@1.4.4+sha512.test", "1.4.3", true)).toThrow("within ^1.4.4; found Bun 1.4.3")
  checkNativeBun("bun@1.4.4+sha512.test", "1.4.5", true)
  const original = fixtureLaunch(scope.scratch)
  expect(validateLaunch({ ...original, bunVersion: "1.4.4+build.2" }).bunVersion).toBe("1.4.4+build.2")
})

test("only one newer-Bun advisory goes to stderr, not JSON stdout or quiet runner rechecks", async () => {
  const root = await temp(), config = join(root, "bunfig.toml"), script = join(root, "bun-version.ts")
  await writeFile(config, '[install]\nauto = "disable"\n', { flag: "wx" })
  await writeFile(script, `
    const { checkNativeBun } = await import(${JSON.stringify(new URL("../source.ts", import.meta.url).href)})
    checkNativeBun("bun@1.4.4", "1.4.4")
    checkNativeBun("bun@1.4.4", "1.4.4+build.2")
    checkNativeBun("bun@1.4.4", "1.4.5", true)
    checkNativeBun("bun@1.4.4", "1.4.10")
    checkNativeBun("bun@1.4.4", "1.4.10")
    console.log(JSON.stringify({ accepted: true }))
  `, { flag: "wx" })
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "BUN_OPTIONS"))
  const result = Bun.spawnSync([process.execPath, `--config=${config}`, "--no-env-file", "--no-install", script], { cwd: root, env, timeout: 8_000 })
  if (result.exitCode !== 0) throw new Error(`Compatibility probe failed: ${result.stderr.toString()}`)
  expect(result.stdout.toString().trim()).toBe('{"accepted":true}')
  expect(result.stderr.toString().trim().split(/\r?\n/)).toEqual(["Interlink: Bun 1.4.10 is newer than the release-tested Bun 1.4.4."])
})

test("an appearing DB parent needs a fresh canonical proof, not just a successful lstat", async () => {
  const root = await temp(TEST_ROOT), config = join(root, "bunfig.toml"), script = join(root, "path-race.test.ts")
  await writeFile(config, "# isolated path guard regression\n", { flag: "wx" })
  // Mock only the timing of observations, in a separate process; the filesystem operations are real.
  await writeFile(script, `
    import { expect, mock, test } from "bun:test"
    import * as actual from "node:fs/promises"
    import { join } from "node:path"
    const fs = { ...actual }, root = import.meta.dir
    const other = join(root, "other"), created = join(root, "created"), swapped = join(root, "swapped")
    const vanished = join(root, "vanished"), dangling = join(root, "dangling")
    const aliased = join(root, "arriving link"), denied = join(root, "denied second sample")
    const kind = process.platform === "win32" ? "junction" : "dir"
    await fs.mkdir(other)
    await fs.symlink(join(root, "missing-target"), dangling, kind)
    const samples = new Map()
    mock.module("node:fs/promises", () => ({ ...fs,
      async realpath(path) {
        const count = (samples.get(path) ?? 0) + 1
        samples.set(path, count)
        if (path === denied && count === 2) throw Object.assign(new Error("fixture access refusal"), { code: "EACCES" })
        return fs.realpath(path).catch(async (error) => {
          if (error.code === "ENOENT" && count === 1) {
            if ([created, swapped, vanished, denied].includes(path)) await fs.mkdir(path)
            if (path === aliased) await fs.symlink(other, path, kind)
          }
          throw error
        })
      },
      async lstat(path) {
        const item = await fs.lstat(path)
        if (path === swapped || path === vanished) await fs.rmdir(path)
        if (path === swapped) await fs.symlink(other, path, kind)
        return item
      },
    }))
    const { noRedirect } = await import(${JSON.stringify(new URL("../state.ts", import.meta.url).href)})
    test("fresh canonical sample discriminates ordinary creation from missing and redirected paths", async () => {
      await expect(noRedirect(join(created, "fixture.db"))).resolves.toBeUndefined()
      await expect(noRedirect(join(swapped, "fixture.db"))).rejects.toThrow("symlink/reparse redirect")
      await expect(noRedirect(join(vanished, "fixture.db"))).rejects.toThrow("unresolved filesystem redirect")
      await expect(noRedirect(join(aliased, "fixture.db"))).rejects.toThrow("redirect")
      await expect(noRedirect(join(dangling, "fixture.db"))).rejects.toThrow("unresolved filesystem redirect")
      await expect(noRedirect(join(denied, "fixture.db"))).rejects.toThrow("path cannot be inspected")
      expect([created, swapped, vanished, denied].map((path) => samples.get(path))).toEqual([2, 2, 2, 2])
      console.log("canonical path contrasts executed")
    })
  `, { flag: "wx" })
  const child = Bun.spawnSync([process.execPath, `--config=${config}`, "--no-install", "--no-env-file", "test", script], {
    cwd: root, env: { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root, TMPDIR: root }, timeout: 8_000,
    stdout: "pipe", stderr: "pipe",
  })
  if (child.exitCode !== 0) throw new Error(`Isolated path check failed: ${child.stderr.toString().slice(-2200)}`)
  expect(child.stdout.toString()).toContain("canonical path contrasts executed")
})

function fixtureGit(git: string, cwd: string, context: { home: string }, ...args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_|^(?:HOME|XDG_CONFIG_HOME)$/i.test(key)))
  const result = Bun.spawnSync([git, ...args], { cwd, timeout: 7_000, env: { ...env, HOME: context.home, GIT_TERMINAL_PROMPT: "0" } })
  if (result.exitCode !== 0) throw new Error(`fixture Git ${args[0]} failed (${result.exitCode}): ${gitDiagnostic(result.stderr.toString()) ?? "no diagnostic"}`)
  return result.stdout.toString()
}

test("Q2 Git custody accepts a fresh CRLF clone and an mtime-only touch, not a source edit", async () => {
  // A marked test root may already be long. Do not add the suite UUID to Git's .git/objects paths.
  const root = await temp(TEST_ROOT), seed = join(root, "seed"), clone = join(root, "fresh clone with spaces"), home = join(root, "git caller")
  const rebound = join(root, "isolated service profile")
  for (const path of [seed, home, rebound]) await mkdir(path)
  const git = Bun.which("git")
  if (!git) throw new Error("Git required for the source guard test")
  // Model a user's ordinary global config, not a command-specific Git override or a real user profile.
  await writeFile(join(home, ".gitconfig"), "[core]\n\tautocrlf = true\n")
  await writeFile(join(rebound, ".gitconfig"), "[core]\n\tautocrlf = false\n")
  fixtureGit(git, seed, { home }, "init", "--quiet")
  await writeFile(join(seed, "fixture.ts"), "export {}\n")
  fixtureGit(git, seed, { home }, "add", "--", "fixture.ts")
  fixtureGit(git, seed, { home }, "-c", "user.name=Source guard fixture", "-c", "user.email=fixture@invalid", "commit", "--quiet", "-m", "source")
  fixtureGit(git, root, { home }, "clone", "--quiet", "--", seed, clone)
  const file = join(clone, "fixture.ts"), original = (await readFile(file)).toString()
  expect(original).toBe("export {}\r\n")
  const mine = cleanCommit(clone, git, { home })
  expect(mine).toMatch(/^[a-f0-9]{40}$/)
  await utimes(file, new Date(), new Date(1_700_000_000_000))
  expect(() => cleanCommit(clone, git, { home: rebound })).toThrow("tracked-clean checkout") // Opposite config, same bytes.
  expect(cleanCommit(clone, git, { home })).toBe(mine)
  await writeFile(file, original.replace("{}", "{ changed }"))
  expect(() => cleanCommit(clone, git, { home })).toThrow("tracked-clean checkout")
  expect(() => gitRead(git, clone, ["ls-files", "--error-unmatch", "--", "absent-fixture.ts"], 7_000, { home }))
    .toThrow(/required tracked files failed \(exit \d+\): .*absent-fixture\.ts/)
  expect(() => gitRead(join(root, "missing git"), clone, ["status"], 7_000, { home })).toThrow("Git status could not start")
})

test("Git failure keeps a fatal line and its cause behind earlier warnings", () => {
  const diagnostic = gitDiagnostic(`warning: CRLF conversion\n fatal: could not unlink 'C:/fixture/${"x".repeat(300)}': Filename too long\r\nerror: second failure`)
  expect(diagnostic).toStartWith("fatal: could not unlink")
  expect(diagnostic).toEndWith("Filename too long")
  expect(diagnostic!.length).toBeLessThanOrEqual(240)
  expect(gitDiagnostic("warning: fallback\nother detail")).toBe("warning: fallback")
  expect(gitDiagnostic("\n")).toBeUndefined()
})

test.skipIf(process.platform !== "win32" || !Bun.which("pwsh.exe"))("recorded Windows scratch PATH retains available PowerShell 7", () => {
  const pwsh = optionalPowerShellDirectory([() => Bun.which("pwsh.exe")])
  if (!pwsh) return // The missing/Store paths are tested explicitly below; this is the positive local-install integration case.
  const launch = captureLaunch(scope.scratch)
  expect(launch.path.split(delimiter).some((folder) => samePath(folder, pwsh))).toBe(true)
  expect(samePath(pwsh, dirname(launch.powershell))).toBe(false) // System PS 5.1 still runs the controlled process probes.
})
test.skipIf(process.platform !== "win32")("missing optional pwsh has a clean fallback, not a launch refusal", async () => {
  const root = await temp()
  expect(optionalPowerShellDirectory([() => null, () => join(root, "missing", "pwsh.exe")])).toBeUndefined()
  expect(optionalPowerShellDirectory([() => { throw new Error("fixture lookup failure") }])).toBeUndefined()
})
test.skipIf(process.platform !== "win32")("the WindowsApps pwsh alias never adds a PATH directory and local installation still can", async () => {
  const root = await temp(), store = join(root, "WindowsApps"), local = join(root, "Program Files", "PowerShell", "7")
  for (const directory of [store, local]) {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, "pwsh.exe"), "fixture path only; never run")
  }
  // Use an actually resolvable file inside WindowsApps: simply suppressing realpath failures cannot satisfy this control.
  expect(optionalPowerShellDirectory([() => join(store, "pwsh.exe")])).toBeUndefined()
  expect(optionalPowerShellDirectory([() => join(store, "pwsh.exe"), () => join(local, "pwsh.exe")])).toBe(local)
})
test.skipIf(process.platform !== "win32")("Git keeps HOME absent and resolves the recorded HOMEDRIVE/HOMEPATH before USERPROFILE", async () => {
  const root = await temp(), redirected = join(root, "redirected home"), profile = join(root, "other user profile")
  for (const [path, text] of [[redirected, "drive-path"], [profile, "profile"]] as const) {
    await mkdir(path); await writeFile(join(path, ".gitconfig"), `[sourcefixture]\n\tchoice = ${text}\n`)
  }
  const git = Bun.which("git")
  if (!git) throw new Error("Git required for the source guard test")
  const args = ["config", "--get", "sourcefixture.choice"]
  const config = { userProfile: profile, homeDrive: redirected.slice(0, 2), homePath: redirected.slice(2) }
  expect(gitRead(git, root, args, 7_000, config).trim()).toBe("drive-path")
  expect(gitRead(git, root, args, 7_000, { ...config, home: profile }).trim()).toBe("profile")
})

test("Q2a literal Bun config runs entry AND preload and ignores caller-local Bun config", async () => {
  const cwd = await temp(), dir = join(cwd, "explicit source with spaces")
  await mkdir(dir)
  const config = join(dir, "bunfig.toml"), preload = join(dir, "explicit preload.ts"), entry = join(dir, "entry smoke.ts")
  await writeFile(config, '[install]\nauto = "disable"\n')
  await writeFile(join(cwd, "bunfig.toml"), 'preload = ["./caller.ts"]\n')
  await writeFile(join(cwd, "caller.ts"), 'console.log("unwanted caller preload")\n')
  await writeFile(preload, 'console.log("explicit preload ran")\n')
  await writeFile(entry, 'console.log(JSON.stringify({ entry: Bun.version, argv: process.argv.slice(2) }))\n')
  const run = (argv: string[]) => {
    const result = Bun.spawnSync([process.execPath, ...argv], { cwd, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "BUN_OPTIONS")), timeout: 6_000 })
    expect(result.exitCode).toBe(0)
    return result.stdout.toString().trim().split(/\r?\n/)
  }
  expect(run(["--no-env-file", "--no-install", entry])[0]).toBe("unwanted caller preload")
  const args = ["space value", "trailing path\\", "apostrophe's value", "semi;colon"]
  expect(run([`--config=${config}`, "--no-env-file", "--no-install", "--preload", preload, entry, ...args]))
    .toEqual(["explicit preload ran", JSON.stringify({ entry: Bun.version, argv: args })])
})
test.skipIf(process.platform !== "linux")("the Linux attach recipe passes exact quoted paths to env, not shell fragments", () => {
  const root = "/fixture path/with ';$(printf unexpected)"
  const control = `${root}/control`, scratch = `${root}/scratch`, base = `${scratch}/owned/state`
  const native = linuxAttachRecipe(root, "http://127.0.0.1:28920", "ses_root", viewerRootHints(control, scratch, `${base}/opencode/service-local.json`))
  const sampled = Bun.spawnSync(["/bin/bash", "--noprofile", "--norc", "-c", `set -- ${native}; printf '%s\\0' "$@"`], { timeout: 4_000 })
  expect(sampled.exitCode).toBe(0)
  const argv = sampled.stdout.toString().split("\0").slice(0, -1)
  expect(argv.slice(0, 10)).toEqual(["/usr/bin/env", ...VIEWER_ROOT_ENVS.flatMap((key) => ["-u", key]),
    ...VIEWER_ROOT_ENVS.map((key, index) => `${key}=${[control, scratch, base][index]}`)])
  expect(argv.slice(-5)).toEqual([root, "--server", "http://127.0.0.1:28920", "--session", "ses_root"])
  // The producer's own Bun, config, flags, preload and entry, exactly: an extra flag between the checked ends, such as
  // --conditions=browser (whose browser builds OpenTUI 0.9's TUI cannot run), must fail here rather than pass unseen.
  const checkout = resolve(dirname(DRIVER), "..", "..", "..")
  const launch = [process.execPath, `--config=${join(dirname(DRIVER), "bunfig.toml")}`, "--no-env-file", "--no-install", "--preload",
    join(checkout, "packages", "tui", "node_modules", "@opentui", "solid", "scripts", "preload.js"), join(checkout, "packages", "cli", "src", "index.ts")]
  expect(argv.slice(10, -5)).toEqual(launch)
  expect(argv).toHaveLength(10 + launch.length + 5)
  const old = [...argv.slice(0, 14), "--conditions=browser", ...argv.slice(14)] // the pre-fix recipe's shape
  expect(old.slice(10, -5)).not.toEqual(launch)
})

test("the process fixture confines roots even with forged env; a different in-scope namespace still has no provisioning rights", async () => {
  const alternate = join(scope.root, "other-control")
  const forged = join(scope.root, "..", "..", "..", "outside-the-fixture")
  await expect(ensureStateRoot({ ...process.env, [STATE_ROOT_ENV]: forged, [TEST_MODE_ENV]: "0", [TEST_ROOT_ENV]: "" })).rejects.toThrow("TEST SAFETY")
  await expect(ensureStateRoot({ ...process.env, [STATE_ROOT_ENV]: alternate })).rejects.toThrow("control root differs")
  await expect(lstat(alternate)).rejects.toHaveProperty("code", "ENOENT")
  expect(await ensureStateRoot()).toBe(scope.control)
})

test("source-name scan distinguishes ignored load candidates from installed/data roots and .gitignore", async () => {
  const root = await temp(TEST_ROOT), skill = join(root, "acf", "skills", "sub-instance-interlink"), pkg = join(root, "packages", "cli")
  const home = join(root, "git fixture user")
  await mkdir(home)
  await mkdir(skill, { recursive: true }); await mkdir(join(pkg, "src"), { recursive: true })
  await writeFile(join(root, "package.json"), "{}\n"); await writeFile(join(pkg, "package.json"), "{}\n")
  await writeFile(join(pkg, "src", "index.ts"), "export {}")
  await writeFile(join(skill, "oc-interlink-v2.ts"), "export {}")
  await writeFile(join(root, ".gitignore"), "shadow.ts\n.state/\nnode_modules/\n")
  const git = Bun.which("git")
  if (!git) throw new Error("Git required for the source guard test")
  const gitRun = (...args: string[]) => fixtureGit(git, root, { home }, ...args)
  gitRun("init", "--quiet")
  gitRun("add", "--", ".gitignore", "acf/skills/sub-instance-interlink", "package.json", "packages/cli/package.json", "packages/cli/src/index.ts")
  await mkdir(join(pkg, ".state")); await mkdir(join(pkg, "src", "node_modules"))
  await writeFile(join(pkg, ".state", "sams.db-wal"), "fixture")
  await writeFile(join(pkg, ".state", "not-source.ts"), "fixture")
  await writeFile(join(pkg, "src", "node_modules", "not-source.ts"), "fixture")
  await writeFile(join(pkg, ".gitignore"), "fixture\n")
  const report = await checkCandidates(root, git, { home })
  expect(report.elapsedMs).toBeLessThan(10_000)
  expect(report.scanned.some((path) => /node_modules|\.state/.test(path))).toBe(false)
  expect(report.scanned).toContain("packages/cli/src")
  await writeFile(join(pkg, "src", "shadow.ts"), "ignored but loadable")
  await expect(checkCandidates(root, git, { home })).rejects.toThrow("untracked load candidate packages/cli/src/shadow.ts")
  await unlink(join(pkg, "src", "shadow.ts"))
  await mkdir(join(pkg, "src", ".state")); await writeFile(join(pkg, "src", ".state", "also-source.ts"), "fixture")
  await expect(checkCandidates(root, git, { home })).rejects.toThrow("untracked load candidate packages/cli/src/.state/also-source.ts")
})

async function gitCaseFixture(root: string) {
  const src = join(root, "packages", "cli", "src"), home = join(root, "git-profile"), config = { home }
  await mkdir(join(root, "acf", "skills", "sub-instance-interlink"), { recursive: true })
  await mkdir(src, { recursive: true }); await mkdir(home)
  await writeFile(join(dirname(src), "package.json"), "{}\n")
  const tracked = join(src, "Loaded.ts"), variant = join(src, "loaded.ts")
  await writeFile(tracked, "export const fixture = 1\n")
  const git = Bun.which("git")
  if (!git) throw new Error("Git required for the source guard test")
  const run = (...args: string[]) => fixtureGit(git, root, config, ...args)
  run("init", "--quiet"); run("config", "--local", "core.ignorecase", "true"); run("add", "--", "packages")
  run("-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "commit", "--quiet", "-m", "source")
  return { git, config, tracked, variant, run }
}

test.skipIf(process.platform !== "win32")("ordinary Git case spelling stays clean without a load-candidate twin", async () => {
  const root = await temp(TEST_ROOT)
  if (caseProof) {
    // Make only this new empty fixture ordinary NTFS; the rest of the qualification uses actual case twins.
    const system = process.env.SystemRoot
    if (!system) throw new Error("SystemRoot required for the marked NTFS fixture")
    const mode = Bun.spawnSync([join(system, "System32", "fsutil.exe"), "file", "setCaseSensitiveInfo", root, "disable"],
      { windowsHide: true, timeout: 4_000 })
    expect(mode.exitCode).toBe(0)
  }
  const { git, config, tracked, variant, run } = await gitCaseFixture(root)
  const staging = join(dirname(tracked), "rename-fixture.tmp")
  await rename(tracked, staging); await rename(staging, variant)
  expect(await realpath(tracked)).toBe(await realpath(variant))
  expect(run("ls-files", "--", "packages/cli/src").trim()).toBe("packages/cli/src/Loaded.ts")
  const commit = cleanCommit(root, git, config)
  await expect(checkCandidates(root, git, config)).resolves.toBeDefined()
  await expect(workingSource(root, git, config)).resolves.toEqual({ commit })
  run("update-index", "--assume-unchanged", "packages/cli/src/Loaded.ts")
  await expect(checkCandidates(root, git, config)).rejects.toThrow("Git status excludes load candidate packages/cli/src/loaded.ts")
})

test.skipIf(!caseProof)("case twins: Git inventory marks a second physical source dirty", async () => {
  const root = await temp(TEST_ROOT), { git, config, tracked, variant } = await gitCaseFixture(root)
  const commit = cleanCommit(root, git, config)
  await writeFile(variant, "export const fixture = 2\n", { flag: "wx" })
  expect(await realpath(tracked)).not.toBe(await realpath(variant))
  expect(cleanCommit(root, git, config)).toBe(commit) // Git's tracked-only check doesn't see the second file.
  await expect(checkCandidates(root, git, config)).rejects.toThrow("untracked load candidate packages/cli/src/loaded.ts")
  await expect(workingSource(root, git, config)).resolves.toMatchObject({ commit, source: { state: "dirty" } })
})

test("working-source receipt admits dirty and Git-less trees but preserves exact path custody", async () => {
  const root = await temp(TEST_ROOT), skill = join(root, "acf", "skills", "sub-instance-interlink"), cli = join(root, "packages", "cli"), src = join(cli, "src")
  const home = join(root, "fixture-git-home"), config = { home }
  for (const path of [skill, src, home]) await mkdir(path, { recursive: true })
  const git = Bun.which("git")
  if (!git) throw new Error("Git required for the shipped source-test fixtures")
  const run = (...args: string[]) => fixtureGit(git, root, config, ...args)
  const entry = join(src, "index.ts"), extra = join(src, "runtime.asset"), docs = join(root, "README.md")
  for (const [file, bytes] of [[entry, "export {}"], [join(cli, "package.json"), "{}"], [docs, "tracked"], [join(root, ".gitignore"), "*.asset\n"]])
    await writeFile(file!, bytes!)
  const snapshot = () => workingSource(root, git, config)
  run("init", "--quiet"); run("add", "--", ".gitignore", "README.md", "packages")
  const digest = expect.stringMatching(/^[a-f0-9]{64}$/)
  expect(await snapshot()).toMatchObject({ commit: null, source: { state: "dirty", digest } })
  run("-c", "user.name=Source fixture", "-c", "user.email=fixture@invalid", "commit", "--quiet", "-m", "source")
  const clean = await snapshot()
  expect(clean).toEqual({ commit: cleanCommit(root, git, config) })
  const paths = { packageDir: cli, entry, preload: join(root, "node_modules", "fixture", "preload.js") }
  expect(await workingSource(root, git, config, { candidateBytes: 1 })).toEqual(clean)
  await writeFile(docs, "tracked change")
  const edited = await snapshot()
  expect(edited).toMatchObject({ commit: clean.commit, source: { state: "dirty", digest } })
  const timed = await workingSource(root, git, config, { gitMs: 0 })
  expect(timed).toEqual({ commit: null, source: { state: "dirty", digest: "unavailable", reason: "git-deadline" } })
  if (process.platform === "linux") {
    // A started Git child that exceeds the deadline must reach the same fallback, not just a pre-spawn check.
    const slowGit = join(root, "slow-git"), entered = join(root, "git-entered")
    await writeFile(slowGit, "#!/bin/sh\nprintf entered > git-entered\nexec /usr/bin/sleep 5\n", { mode: 0o700 })
    expect(await workingSource(root, slowGit, config, { gitMs: 350 })).toEqual(timed)
    expect(await readFile(entered, "utf8")).toBe("entered")
  }
  // A later look may add evidence, but can't make the original uncertain sample look clean or change the source paths.
  expect(samePendingBuild({ ...paths, ...timed }, { ...paths, ...edited })).toBe(true)
  expect(samePendingBuild({ ...paths, ...timed }, { ...paths, ...clean })).toBe(true)
  expect(samePendingBuild({ ...paths, ...edited }, { ...paths, ...timed })).toBe(true)
  expect(samePendingBuild({ ...paths, ...clean }, { ...paths, ...timed })).toBe(false)
  expect(samePendingBuild({ ...paths, ...timed }, { ...paths, entry: join(src, "other.ts"), ...edited })).toBe(false)
  run("add", "--", "README.md")
  const staged = await snapshot()
  expect(staged.source?.digest).not.toBe(edited.source?.digest)
  await writeFile(extra, Buffer.from([0, 0xff, 1]))
  const withExtra = await snapshot()
  expect(withExtra.source?.digest).not.toBe(staged.source?.digest)
  const capped = await workingSource(root, git, config, { candidateBytes: 2 })
  expect(capped).toMatchObject({ commit: clean.commit, source: { state: "dirty", digest, partial: true, reason: "candidate-byte-limit" } })
  expect(samePendingBuild({ ...paths, ...capped }, { ...paths, ...capped })).toBe(true)
  expect(samePendingBuild({ ...paths, ...capped }, { ...paths, ...withExtra })).toBe(false)
  await writeFile(extra, Buffer.from([0, 0xff, 2]))
  expect((await snapshot()).source?.digest).not.toBe(withExtra.source?.digest)
  run("update-index", "--assume-unchanged", "packages/cli/src/index.ts")
  const hidden = await snapshot()
  await writeFile(entry, "export const changed = true")
  expect((await snapshot()).source?.digest).not.toBe(hidden.source?.digest)
  const archive = () => workingSource(root, undefined)
  const noGit = await archive()
  expect(noGit).toMatchObject({ commit: null, source: { state: "no-git", digest } })
  expect((await workingSource(root, undefined, undefined, { candidateBytes: 1 })).source).toMatchObject({ state: "no-git", partial: true })
  await writeFile(entry, "export const changed = false")
  expect((await archive()).source?.digest).not.toBe(noGit.source?.digest)
  await symlink(src, join(skill, "redirected-source"), process.platform === "win32" ? "junction" : "dir")
  await expect(snapshot()).rejects.toThrow("redirected in-scope path")
  await expect(archive()).rejects.toThrow("redirected in-scope path")
})

test("a PATH without rg still captures a launch and notes it once, but Linux cannot proceed without ss", async () => {
  const root = await temp(TEST_ROOT), tools = join(root, "selected-tools"), blank = join(root, "no-tools"), script = join(root, "capture.ts")
  await mkdir(tools); await mkdir(blank)
  const win = process.platform === "win32"
  if (!win) {
    const ss = Bun.which("ss")
    if (!ss) throw new Error("The Linux positive control needs ss")
    await symlink(ss, join(tools, "ss"))
  }
  await writeFile(script, `
    import { captureLaunch, noteMissingRipgrep } from ${JSON.stringify(new URL("../source.ts", import.meta.url).href)}
    try {
      const launch = captureLaunch(${JSON.stringify(scope.scratch)})
      noteMissingRipgrep(launch); noteMissingRipgrep(launch)
      console.log(JSON.stringify({ missing: launch.ripgrepMissing ?? false, path: launch.path }))
    } catch (error) { console.error(error.message); process.exitCode = 1 }
  `)
  const config = fileURLToPath(new URL("../../bunfig.toml", import.meta.url))
  const run = (path: string) => Bun.spawnSync([process.execPath, `--config=${config}`, "--no-env-file", "--no-install", script], {
    cwd: root, env: { PATH: path, SystemRoot: process.env.SystemRoot, TEMP: root, TMPDIR: root }, timeout: 8_000,
  })
  const missing = run(tools)
  if (missing.exitCode !== 0) throw new Error(missing.stderr.toString())
  expect(JSON.parse(missing.stdout.toString()).missing).toBe(true)
  expect(missing.stderr.toString().trim().split(/\r?\n/)).toEqual([
    "Interlink: ripgrep (rg) was not found on PATH. Launch continues; grep and glob will fail in a fresh scratch home.",
  ])
  if (!win) {
    const refused = run(blank)
    expect(refused.exitCode).toBe(1)
    expect(refused.stdout.toString()).toBe("")
    expect(refused.stderr.toString().trim()).toBe("required local ss executable not found on the installed toolchain PATH")
  }
  const search = join(tools, win ? "rg.exe" : "rg")
  await writeFile(search, "fixture file only; never executed", { mode: 0o700 })
  const present = run(tools)
  if (present.exitCode !== 0) throw new Error(present.stderr.toString())
  const selection = JSON.parse(present.stdout.toString())
  expect(selection.missing).toBe(false); expect(selection.path.split(delimiter)).toContain(tools)
  expect(present.stderr.toString()).toBe("")
})

test.skipIf(process.platform !== "linux")("only the known tracked type declaration alias is inventoried without following it", async () => {
  const root = await temp(), skill = join(root, "acf", "skills", "sub-instance-interlink"), app = join(root, "packages", "app")
  const home = join(root, "git fixture user")
  await mkdir(home)
  const alias = join(app, "src", "custom-elements.d.ts"), git = Bun.which("git")
  if (!git) throw new Error("Git required for the source guard test")
  await mkdir(skill, { recursive: true }); await mkdir(join(app, "src"), { recursive: true })
  await writeFile(join(app, "package.json"), "{}\n")
  await symlink("../../ui/src/custom-elements.d.ts", alias) // Deliberately dangling: the walk only inventories this link text.
  for (const args of [["init", "--quiet"], ["add", "--", "packages/app"]])
    fixtureGit(git, root, { home }, ...args)
  await expect(checkCandidates(root, git, { home })).resolves.toBeDefined()
  await unlink(alias); await symlink("../../other/src/custom-elements.d.ts", alias)
  await expect(checkCandidates(root, git, { home })).rejects.toThrow("redirected in-scope path")
})

test("only fresh setup is admitted; rebound global roots don't launder lexical project ancestors", async () => {
  if (pathWithin(homedir(), TEST_ROOT)) throw new Error(`${TEST_ROOT_ENV} for this case must be outside the user profile; see Shipped tests`)
  const root = await temp(), home = join(root, "home"), profile = join(root, "simulated profile"), dir = join(home, "project")
  await mkdir(join(home, "config", "opencode"), { recursive: true })
  await writeFile(join(home, "test-root-owner.json"), "{}\n")
  await expect(assertFreshHome(home)).resolves.toBeUndefined()
  const db = join(home, "config", "opencode", "preexisting.db")
  await writeFile(db, "fixture")
  await expect(assertFreshHome(home, undefined, db)).rejects.toThrow("database already exists")
  await mkdir(join(home, "state"))
  await expect(assertFreshHome(home)).rejects.toThrow("fresh scratch home")
  await mkdir(dir)
  await mkdir(join(home, ".agents")); await mkdir(join(home, ".claude"))
  try { await assertOwnedLocation(home, dir) } catch (error) {
    throw new Error(`${TEST_ROOT_ENV} needs clean project ancestry; choose a fixture folder outside any project/profile config: ${String(error)}`)
  }
  await mkdir(join(profile, ".opencode", "bin"), { recursive: true })
  const alias = join(profile, "alternate project spelling")
  await symlink(dir, alias, process.platform === "win32" ? "junction" : "dir")
  await expect(assertOwnedLocation(home, alias)).rejects.toThrow(".opencode")
})

test("an ancestor can keep Claude settings and agent notes, not outside skill sources", async () => {
  const root = await temp(TEST_ROOT), profile = join(root, "user profile"), project = join(profile, "project"), home = join(root, "owned")
  for (const path of [project, home, join(profile, ".claude"), join(profile, ".agents")]) await mkdir(path, { recursive: true })
  await writeFile(join(profile, ".claude", "settings.json"), "{}")
  await writeFile(join(profile, ".agents", "notes.md"), "not a skill")
  await expect(assertOwnedLocation(home, project)).resolves.toBeUndefined()
  for (const name of [".claude", ".agents"]) {
    const contained = join(home, name, "skills"), outside = join(profile, name, "skills")
    await mkdir(contained, { recursive: true })
    await expect(assertOwnedLocation(home, home)).resolves.toBeUndefined()
    await mkdir(outside)
    await expect(assertOwnedLocation(home, project)).rejects.toThrow(`Cannot isolate the test home: OpenCode would read outside configuration or skills at ${outside}. Choose a project`)
    await rm(outside, { recursive: true })
  }
})
