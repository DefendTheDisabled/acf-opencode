import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { captureLaunch, checkCandidates, checkNativeBun, cleanCommit, gitDiagnostic, gitRead, linuxAttachRecipe, optionalPowerShellDirectory } from "../source.ts"
import { assertFreshHome, assertOwnedLocation, assertTestPaths, ensureStateRoot, noRedirect, pathWithin, samePath, STATE_ROOT_ENV, TEST_MODE_ENV, TEST_ROOT_ENV, VIEWER_ROOT_ENVS, validateLaunch, viewerRootHints } from "../state.ts"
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
  expect(run([`--config=${config}`, "--no-env-file", "--no-install", "--conditions=browser", "--preload", preload, entry, ...args]))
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
