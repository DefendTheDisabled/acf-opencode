// Process-level tests: real Git, real SQLite, real processes; fake builds (test/fixture/cli.ts) stand in for OpenCode.
// They prove the launcher's logic; qualification on the real build proves Core's contracts (CP-ocp-118 §9.3).

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Database } from "bun:sqlite"
import { clone, dir, home, ids, git, pause, exitAt, registration, startSlotService, SOURCE, WIN, type Clone, type Home } from "./helpers.ts"

const T = 300_000
const BASE = ids("one", "two")
const MORE = [...BASE, "20260201000000_three"]
// Declared Bun versions around the one running the tests: older patch and older minor (this Bun is newer and runs them),
// newer patch and next major (this Bun is older), and an earlier major (this Bun is a later major).
const [BM, Bm, Bp] = Bun.version.split(/[-+]/)[0].split(".").map(Number)
const BUNS: Record<string, string | undefined> = {
  patch: Bp > 0 ? `${BM}.${Bm}.${Bp - 1}` : undefined,
  minor: Bm > 0 ? `${BM}.${Bm - 1}.0` : undefined,
  newer: `${BM}.${Bm}.${Bp + 1}`,
  major: `${BM + 1}.0.0`,
  zero: BM > 0 ? `${BM - 1}.${Bm}.0` : undefined,
}
let c: Clone
const commits: Record<string, string> = {}
const homes: Home[] = []

beforeAll(() => {
  c = clone()
  commits.A = c.build("A", BASE, "v1.0.0-acf.1")
  commits.B = c.build("B", BASE, "v1.0.0-acf.2")
  commits.C = c.build("C", MORE, "v1.1.0-acf.1")
  commits.D = c.build("D", BASE)
  git(c.root, "branch", "dev", commits.D)
  // C2: a corrected build carrying C's migration. E: a build whose own bootstrap writes a migration its files lack.
  commits.C2 = c.build("C2", MORE, "v1.1.0-acf.2")
  commits.E = c.build("E", BASE, undefined, (root) => fs.writeFileSync(path.join(root, "migrations.json"), JSON.stringify([...BASE, "20260101000005_hidden"])))
  git(c.root, "branch", "hidden", commits.E)
  // F: a build whose test start answers without naming its process (its own control file; the test start passes no
  // fixture variables).
  commits.F = c.build("F", BASE, undefined, (root) => fs.writeFileSync(path.join(root, ".fixture-control.json"), JSON.stringify({ F: { serve: "nopid:0" } })))
  git(c.root, "branch", "smokebad", commits.F)
  // G and H: releases that bundle skills (acf/skills), as builds from e873a4fd88 on do.
  commits.G = c.build("G", BASE, "v1.0.0-acf.3", (root) => {
    fs.mkdirSync(path.join(root, "acf", "skills", "sub-instance-interlink"), { recursive: true })
    fs.writeFileSync(path.join(root, "acf", "skills", "sub-instance-interlink", "SKILL.md"), "---\nname: sub-instance-interlink\ndescription: fixture\n---\n")
  })
  commits.H = c.build("H", BASE, "v1.0.0-acf.4")
  // P: a build whose packages/cli/bunfig.toml names a preload, as OpenCode's does. Q: one whose file also sets something
  // the launcher cannot carry outside packages/cli.
  const cliBunfig = (root: string, text: string) => fs.writeFileSync(path.join(root, "packages", "cli", "bunfig.toml"), text)
  commits.P = c.build("P", BASE, undefined, (root) => {
    fs.writeFileSync(path.join(root, "packages", "cli", "fixture-preload.ts"), 'Reflect.set(globalThis, "acfFixturePreload", true)\n')
    cliBunfig(root, 'preload = ["./fixture-preload.ts"]\n\n[test]\npreload = ["./fixture-preload.ts"]\n')
  })
  git(c.root, "branch", "preload", commits.P)
  commits.Q = c.build("Q", BASE, undefined, (root) => cliBunfig(root, 'smol = true\npreload = ["./fixture-preload.ts"]\n'))
  git(c.root, "branch", "badbunfig", commits.Q)
  // S: a build whose own service stop refuses, as OpenCode's does on Linux without lsof (Q's bunfig.toml removed).
  commits.S = c.build("S", BASE, undefined, (root) => {
    fs.rmSync(path.join(root, "packages", "cli", "bunfig.toml"), { force: true })
    fs.writeFileSync(path.join(root, ".fixture-control.json"), JSON.stringify({ S: { stop: "refuse" } }))
  })
  git(c.root, "branch", "stopfail", commits.S)
  // Builds declaring another Bun than the one running the tests (the last builds: each rewrites package.json).
  for (const [name, version] of Object.entries(BUNS))
    if (version) {
      c.build(`bun-${name}`, BASE, undefined, (root) => {
        // A packages/cli/bunfig.toml may still be in the working tree; these builds are otherwise like A.
        fs.rmSync(path.join(root, "packages", "cli", "bunfig.toml"), { force: true })
        fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", private: true, packageManager: `bun@${version}` }, null, 2))
      })
      git(c.root, "branch", `bun-${name}`)
    }
  git(c.root, "checkout", "--quiet", commits.A)
  // Many builds of Git work: past the default 5-second hook limit on a loaded machine.
}, 120_000)

// One `service stop` per slot of every home the file made, one at a time: past the default 5-second hook limit on a
// loaded machine.
afterAll(async () => {
  for (const h of homes) await h.stopAll()
}, 120_000)

function track(h: Home) {
  homes.push(h)
  return h
}

async function installed(label: string, ref = "v1.0.0-acf.1", env: Record<string, string> = {}) {
  const h = track(home(label, env))
  const result = await h.install(c, ref)
  if (result.code !== 0) throw new Error(`install failed (${result.code}):\n${result.out}`)
  return h
}

async function prepared(label: string, ref = "v1.0.0-acf.2") {
  const h = await installed(label)
  const result = await h.run(["prepare", ref])
  if (result.code !== 0) throw new Error(`prepare failed (${result.code}):\n${result.out}`)
  return h
}

// A database whose last change is only in its -wal file: the writer is killed, so nothing checkpoints it.
async function walDatabase(file: string, migrations: string[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const code = [
    `const { Database } = require("bun:sqlite")`,
    `const db = new Database(${JSON.stringify(file)}, { create: true })`,
    `db.exec("PRAGMA journal_mode = WAL")`,
    `db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)")`,
    `db.exec("CREATE TABLE sentinel (value TEXT)")`,
    `db.exec("CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)")`,
    `for (const id of ${JSON.stringify(migrations)}) db.query("INSERT INTO migration VALUES (?, 1)").run(id)`,
    `db.query("INSERT INTO sentinel VALUES ('kept')").run()`,
    `db.exec("PRAGMA wal_checkpoint(TRUNCATE)")`,
    `db.exec("PRAGMA wal_autocheckpoint = 0")`,
    `db.query("INSERT INTO sentinel VALUES ('in-wal')").run()`,
    `console.log("ready")`,
    `setInterval(() => {}, 1000)`,
  ].join("\n")
  const child = Bun.spawn({ cmd: [process.execPath, "-e", code], stdout: "pipe", stderr: "pipe" })
  const reader = child.stdout.getReader()
  let seen = ""
  while (!seen.includes("ready")) {
    const chunk = await reader.read()
    if (chunk.done) break
    seen += new TextDecoder().decode(chunk.value)
  }
  child.kill("SIGKILL")
  await child.exited
  if (!seen.includes("ready")) throw new Error(`walDatabase: ${await new Response(child.stderr).text()}`)
}

const ok = (result: { code: number; out: string }) => expect(result.code, result.out).toBe(0)
const serves = (h: Home, name?: string) => h.records_("serve").filter((item) => name === undefined || item.name === name)
const db = (h: Home) => path.join(h.home, "data", "acf.db")
function writeLedger(h: Home, change: (db: Database) => void) {
  const handle = new Database(db(h))
  change(handle)
  handle.close()
}
const settingsFile = (h: Home) => path.join(h.home, "config", "opencode", "service-local.json")
// A live process that is not ACF's, for registrations that must not be acted on.
function bystander() {
  const child = Bun.spawn({ cmd: [process.execPath, "-e", "setInterval(() => {}, 1000)"], stdout: "ignore", stderr: "ignore" })
  const alive = () => {
    try {
      process.kill(child.pid, 0)
      return true
    } catch {
      return false
    }
  }
  return { pid: child.pid, alive, end: () => child.kill() }
}

describe("install", () => {
  test(
    "T-INSTALL-1 fresh home with the README's command: layout, port, first build current, database created",
    async () => {
      const h = track(home("install-fresh"))
      const result = await h.install(c, "v1.0.0-acf.1")
      ok(result)
      const state = h.state()
      expect(state.current.commit).toBe(commits.A)
      expect(state.current.slot).toBe("a")
      expect(state.fresh_db).toBe(false)
      expect(h.ledger()).toEqual(BASE)
      expect(JSON.parse(fs.readFileSync(settingsFile(h), "utf8")).port).toBeGreaterThanOrEqual(28911)
      for (const name of WIN ? ["acf.cmd", "acf-update.cmd", "acf-rollback.cmd"] : ["acf", "acf-update", "acf-rollback"])
        expect(fs.existsSync(path.join(h.home, name))).toBe(true)
      expect(fs.existsSync(path.join(h.home, "state", "opencode", "acf-launcher.json"))).toBe(true)
      expect(fs.readdirSync(path.join(h.home, "tmp"))).toEqual([])
      expect(registration(h)?.pid).toBeGreaterThan(0)
    },
    T,
  )

  test(
    "T-INSTALL-2 a guide-made home is adopted with its database; a running service and a migrating release refuse",
    async () => {
      const h = track(home("install-adopt"))
      const guide = {
        ...h.env,
        XDG_CONFIG_HOME: path.join(h.home, "config"),
        XDG_DATA_HOME: path.join(h.home, "data"),
        XDG_STATE_HOME: path.join(h.home, "state"),
        XDG_CACHE_HOME: path.join(h.home, "cache"),
        OPENCODE_DB: db(h),
      }
      fs.mkdirSync(path.join(h.home, "config", "opencode"), { recursive: true })
      fs.writeFileSync(settingsFile(h), JSON.stringify({ port: 28990 }))
      const cli = path.join(c.root, "packages", "cli")
      const guideRun = (...args: string[]) =>
        Bun.spawnSync({ cmd: [process.execPath, "--cwd", cli, "--no-env-file", "--no-install", path.join(cli, "src", "index.ts"), ...args], env: guide }).exitCode
      expect(guideRun("service", "start")).toBe(0)
      const running = await h.install(c, "v1.0.0-acf.1")
      expect(running.code).toBe(1)
      expect(running.out).toContain("stop it first")
      expect(guideRun("service", "stop")).toBe(0)
      const migrating = await h.install(c, "v1.1.0-acf.1")
      expect(migrating.code).toBe(1)
      expect(migrating.out).toContain("would migrate the existing database")
      ok(await h.install(c, "v1.0.0-acf.1"))
      expect(h.ledger()).toEqual(BASE)
      expect(h.sentinel()).toEqual(["kept"])
      expect(JSON.parse(fs.readFileSync(settingsFile(h), "utf8")).port).toBe(28990)
    },
    T,
  )

  test(
    "T-INSTALL-3 data in OpenCode's default folders refuses without --fresh, with no copy instructions; --fresh starts a separate home",
    async () => {
      const h = track(home("install-default"))
      const data = path.join(h.user, ".local", "share", "opencode")
      fs.mkdirSync(data, { recursive: true })
      fs.writeFileSync(path.join(data, "opencode-local.db"), "x")
      const refused = await h.install(c, "v1.0.0-acf.1")
      expect(refused.code).toBe(1)
      expect(refused.out).toContain("does not use or move it")
      expect(refused.out).not.toMatch(/\bcopy\b/i)
      expect(fs.readFileSync(path.join(data, "opencode-local.db"), "utf8")).toBe("x")
      ok(await h.install(c, "v1.0.0-acf.1", ["--fresh"]))
      expect(fs.readFileSync(path.join(data, "opencode-local.db"), "utf8")).toBe("x")
    },
    T,
  )

  test(
    "T-INSTALL-4 a first install killed after its service is ready commits on install again; one killed before its start was recorded resumes",
    async () => {
      const h = track(home("install-killed"))
      const clear = exitAt(h, "switch-ready")
      expect((await h.install(c, "v1.0.0-acf.1")).code).toBe(137)
      clear()
      expect(h.state().pending.operation).toBe("install")
      expect((await h.run(["run", "--help"])).out).toContain("interrupted")
      // The resume hint names the command that works: install, from the clone, with the release and this home.
      const hint = "run install again from your clone:\n  bun --no-env-file --no-install acf/launcher/launcher.ts install v1.0.0-acf.1 --home "
      const told = await h.run(["status"])
      expect(told.out).toContain(`To resume it, ${hint}`)
      expect(told.out).not.toContain("acf-update install")
      const recovering = await h.run(["apply", "--yes"])
      expect(recovering.code, recovering.out).toBe(1)
      expect(recovering.out).toContain("a first install of v1.0.0-acf.1")
      expect(recovering.out).toContain(`to resume it, ${hint}`)
      // Control: the home's own copy, the one acf-update runs, cannot run install, even where the folder above the home is
      // a Git repository's root (the copy's grandparent then passes a clone-root check).
      const parent = path.dirname(h.home)
      Bun.spawnSync({ cmd: ["git", "init", "--quiet", parent], stdout: "ignore", stderr: "ignore" })
      const homeCopy = await h.run(["install", "v1.0.0-acf.1"])
      expect(homeCopy.code, homeCopy.out).toBe(1)
      expect(homeCopy.out).toContain("run install from your clone")
      fs.rmSync(path.join(parent, ".git"), { recursive: true, force: true })
      expect(h.state().pending.operation).toBe("install")
      ok(await h.install(c, "v1.0.0-acf.1"))
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.state().pending).toBeUndefined()

      // A ready service whose slot no longer is the worktree this install made (its .git names another worktree of the
      // clone, at the same commit): install holds, commits nothing and stops nothing.
      const h3 = track(home("install-ready-replaced"))
      const clear3 = exitAt(h3, "switch-ready")
      expect((await h3.install(c, "v1.0.0-acf.1")).code).toBe(137)
      clear3()
      const pid = registration(h3)?.pid
      expect(pid).toBeDefined()
      const made = path.join(dir("ready-replaced"), "wt")
      git(c.root, "worktree", "add", "--quiet", "--detach", made, commits.A)
      const dotgit = path.join(h3.home, "slots", "a", ".git")
      const own = fs.readFileSync(dotgit, "utf8")
      fs.writeFileSync(dotgit, fs.readFileSync(path.join(made, ".git"), "utf8"))
      try {
        const held = await h3.install(c, "v1.0.0-acf.1")
        expect(held.code, held.out).toBe(3)
        expect(held.out).toContain("is not the worktree this install made")
        expect(held.out).toContain("the launcher did not stop it or make this build current")
        expect(h3.state().current).toBeUndefined()
        expect(h3.state().pending.operation).toBe("install")
        expect(registration(h3)?.pid).toBe(pid)
      } finally {
        fs.writeFileSync(dotgit, own)
        git(c.root, "worktree", "remove", "--force", made)
      }
      // The same slot intact again: install commits the ready service.
      ok(await h3.install(c, "v1.0.0-acf.1"))
      expect(h3.state().current.commit).toBe(commits.A)
      // During an interrupted switch, install from another clone goes to status first, not to an install that would refuse.
      const h4 = await prepared("install-clone-pending")
      const clear4 = exitAt(h4, "switch-stopped")
      expect((await h4.run(["apply", "--yes"])).code).toBe(137)
      clear4()
      const config4 = path.join(h4.home, "launcher", "launcher.json")
      const saved4 = fs.readFileSync(config4, "utf8")
      fs.writeFileSync(config4, JSON.stringify({ ...JSON.parse(saved4), clone: path.join(path.dirname(h4.home), "another-clone") }))
      try {
        const switching = await h4.install(c, "v1.0.0-acf.2")
        expect(switching.code, switching.out).toBe(1)
        expect(switching.out).toContain("a switch was interrupted in this home; run acf-update status")
        expect(switching.out).not.toContain("was started from the clone")
      } finally {
        fs.writeFileSync(config4, saved4)
      }

      const h2 = track(home("install-killed-early"))
      // Before the start was recorded (the record at "stopped"): nothing could have created a database yet.
      const clear2 = exitAt(h2, "switch-stopped")
      expect((await h2.install(c, "v1.0.0-acf.1")).code).toBe(137)
      clear2()
      // From another clone than the one it began from, the interrupted install refuses and changes nothing.
      const config = path.join(h2.home, "launcher", "launcher.json")
      const saved = fs.readFileSync(config, "utf8")
      const elsewhere = path.join(path.dirname(h2.home), "another-clone")
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(saved), clone: elsewhere }))
      const mismatch = await h2.install(c, "v1.0.0-acf.1")
      expect(mismatch.code, mismatch.out).toBe(1)
      expect(mismatch.out).toContain(`was started from the clone ${elsewhere}`)
      expect(JSON.parse(fs.readFileSync(config, "utf8")).clone).toBe(elsewhere)
      fs.writeFileSync(config, saved)
      const again = await h2.install(c, "v1.0.0-acf.1")
      ok(again)
      expect(again.out).toContain("Resuming")
      expect(h2.state().current.commit).toBe(commits.A)
    },
    T,
  )

  test(
    "T-INSTALL-13 a folder or checkout of the user's where a slot goes is not taken, by install (nothing written) or prepare; an empty folder is used",
    async () => {
      const h = track(home("install-slot-taken"))
      const slot = path.join(h.home, "slots", "a")
      fs.mkdirSync(slot, { recursive: true })
      fs.writeFileSync(path.join(slot, "notes.txt"), "the user's notes\n")
      const before = fs.readdirSync(h.home).sort()
      const refused = await h.install(c, "v1.0.0-acf.1")
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain(`${slot} is in the way`)
      expect(refused.out).toContain("Nothing was written")
      expect(fs.readdirSync(h.home).sort()).toEqual(before)
      expect(fs.readdirSync(path.join(h.home, "slots"))).toEqual(["a"])
      expect(fs.readFileSync(path.join(slot, "notes.txt"), "utf8")).toBe("the user's notes\n")
      // An empty folder there is not the user's work: install uses it.
      fs.rmSync(path.join(slot, "notes.txt"))
      ok(await h.install(c, "v1.0.0-acf.1"))
      expect(h.state().current.commit).toBe(commits.A)
      // A checkout of the user's own, even of the same clone, has a .git entry but is not a slot of this launcher.
      const h2 = track(home("install-slot-checkout"))
      const theirs = path.join(h2.home, "slots", "a")
      fs.mkdirSync(path.dirname(theirs), { recursive: true })
      git(path.dirname(theirs), "clone", "--quiet", "--no-checkout", c.root, "a")
      git(theirs, "checkout", "--quiet", "--detach", commits.B)
      fs.writeFileSync(path.join(theirs, "mine.txt"), "untracked work\n")
      const listing = fs.readdirSync(h2.home).sort()
      const taken = await h2.install(c, "v1.0.0-acf.1")
      expect(taken.code, taken.out).toBe(1)
      expect(taken.out).toContain(`${theirs} is in the way`)
      expect(fs.readdirSync(h2.home).sort()).toEqual(listing)
      expect(git(theirs, "rev-parse", "HEAD")).toBe(commits.B)
      expect(fs.existsSync(path.join(theirs, "node_modules"))).toBe(false)
      expect(fs.readFileSync(path.join(theirs, "mine.txt"), "utf8")).toBe("untracked work\n")
      // Nor does prepare take, in the other slot of an installed home, a worktree of the same clone that the user made:
      // the clone has it registered there, but this home has no record of a slot b.
      const other = path.join(h.home, "slots", "b")
      git(c.root, "worktree", "add", "--quiet", "--detach", other, commits.A)
      try {
        const prepared = await h.run(["prepare", "v1.0.0-acf.2"])
        expect(prepared.code, prepared.out).toBe(1)
        expect(prepared.out).toContain("is not a slot this launcher made")
        expect(git(other, "rev-parse", "HEAD")).toBe(commits.A)
        expect(fs.existsSync(path.join(other, "node_modules"))).toBe(false)
        expect(h.state().next).toBeUndefined()
      } finally {
        git(c.root, "worktree", "remove", "--force", other)
      }
      // A slot this home made is used again: prepare into b, then into b once more.
      ok(await h.run(["prepare", "v1.0.0-acf.2"]))
      ok(await h.run(["prepare", "dev"]))
      expect(h.state().next.commit).toBe(commits.D)
      // A worktree of the clone made elsewhere and moved into the recorded slot's place (whose own registration stays
      // behind): its .git names another worktree folder, whose gitdir names where it was made, not this slot.
      const made = path.join(dir("moved-worktree"), "wt")
      git(c.root, "worktree", "add", "--quiet", "--detach", made, commits.A)
      fs.rmSync(other, { recursive: true, force: true })
      fs.renameSync(made, other)
      try {
        const replaced = await h.run(["prepare", "v1.0.0-acf.2"])
        expect(replaced.code, replaced.out).toBe(1)
        expect(replaced.out).toContain("is not a slot this launcher made")
        expect(git(other, "rev-parse", "HEAD")).toBe(commits.A)
      } finally {
        fs.renameSync(other, made)
        git(c.root, "worktree", "remove", "--force", made)
        git(c.root, "worktree", "prune")
      }
    },
    T,
  )

  test(
    "T-INSTALL-14 a home whose database is under data/opencode refuses install before anything is written; --fresh, or the database copied with its -wal and -shm files to acf.db's names, installs",
    async () => {
      const h = track(home("install-guide-db"))
      const guideDb = path.join(h.home, "data", "opencode", "opencode-local.db")
      fs.mkdirSync(path.dirname(guideDb), { recursive: true })
      fs.writeFileSync(guideDb, "a database the user cannot see if install starts a new one")
      const before = fs.readdirSync(h.home).sort()
      const refused = await h.install(c, "v1.0.0-acf.1")
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain(guideDb)
      expect(refused.out).toContain(path.join(h.home, "data", "acf.db"))
      expect(refused.out).toContain("Nothing was written")
      expect(fs.readdirSync(h.home).sort()).toEqual(before)
      // Valid but different: the guide's data folder without that database (its logs only) installs.
      const h2 = track(home("install-guide-logs"))
      fs.mkdirSync(path.join(h2.home, "data", "opencode", "log"), { recursive: true })
      fs.writeFileSync(path.join(h2.home, "data", "opencode", "log", "opencode-local.log"), "log\n")
      ok(await h2.install(c, "v1.0.0-acf.1"))
      // --fresh starts this home on a new database and leaves that file where it is.
      ok(await h.install(c, "v1.0.0-acf.1", ["--fresh"]))
      expect(fs.readFileSync(guideDb, "utf8")).toBe("a database the user cannot see if install starts a new one")
      expect(h.state().current.commit).toBe(commits.A)
      // The remedy the refusal names: the database, with its -wal and -shm files under acf.db's names, keeps what only
      // the -wal file held.
      const h3 = track(home("install-guide-copied"))
      const old = path.join(h3.home, "data", "opencode", "opencode-local.db")
      await walDatabase(old, BASE)
      expect(fs.statSync(old + "-wal").size).toBeGreaterThan(0)
      // Calibration: the main file alone does not hold the row the -wal file does.
      const alone = path.join(dir("main-only"), "main.db")
      fs.copyFileSync(old, alone)
      const witness = new Database(alone)
      expect((witness.query("SELECT value FROM sentinel").all() as { value: string }[]).map((row) => row.value)).toEqual(["kept"])
      witness.close()
      for (const suffix of ["", "-wal", "-shm"]) if (fs.existsSync(old + suffix)) fs.copyFileSync(old + suffix, path.join(h3.home, "data", "acf.db" + suffix))
      ok(await h3.install(c, "v1.0.0-acf.1"))
      expect(h3.sentinel()).toEqual(["kept", "in-wal"])
    },
    T,
  )

  test(
    "T-INSTALL-11 a home, and a clone, reached through a link or junction install into the real folders",
    async () => {
      const h = track(home("install-link"))
      fs.mkdirSync(h.home, { recursive: true })
      const kind = WIN ? "junction" : "dir"
      const homeLink = h.home + "-link"
      const cloneLink = c.root + "-link-" + path.basename(path.dirname(h.home))
      fs.symlinkSync(h.home, homeLink, kind)
      fs.symlinkSync(c.root, cloneLink, kind)
      try {
        const child = Bun.spawn({
          cmd: [process.execPath, "--no-env-file", "--no-install", path.join(cloneLink, "acf", "launcher", "launcher.ts"), "install", "v1.0.0-acf.1", "--home", homeLink],
          cwd: cloneLink,
          env: h.env,
          stdout: "pipe",
          stderr: "pipe",
        })
        const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
        const code = await child.exited
        expect(code, out + err).toBe(0)
        expect(out).toContain("leads to")
        expect(fs.existsSync(path.join(h.home, "launcher", "state.json"))).toBe(true)
        expect(h.state().current.commit).toBe(commits.A)
        const status = await h.run(["status"])
        ok(status)
        expect(status.out).toContain("slot a")
      } finally {
        for (const link of [homeLink, cloneLink]) WIN ? fs.rmdirSync(link) : fs.unlinkSync(link) // the link only, never its target
      }
    },
    T,
  )

  test(
    "T-INSTALL-12 install refuses inside an OpenCode shell and into a home inside the clone; from a plain terminal, beside the clone, it runs",
    async () => {
      const h = track(home("install-guards"))
      const run = async (homeDir: string, env: Record<string, string> = {}) => {
        const child = Bun.spawn({
          cmd: [process.execPath, "--no-env-file", "--no-install", path.join(c.root, "acf", "launcher", "launcher.ts"), "install", "v1.0.0-acf.1", "--home", homeDir],
          cwd: c.root,
          env: { ...h.env, ...env },
          stdout: "pipe",
          stderr: "pipe",
        })
        const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
        return { code: await child.exited, out: out + err }
      }
      for (const marker of [{ OPENCODE_SESSION_ID: "ses_x" }, { OPENCODE: "1" }] as Record<string, string>[]) {
        const shell = await run(h.home, marker)
        expect(shell.code, shell.out).toBe(1)
        expect(shell.out).toContain("would interrupt the install part-way")
        expect(fs.existsSync(path.join(h.home, "launcher"))).toBe(false)
      }
      const insideDir = path.join(c.root, "inside-home")
      const inside = await run(insideDir)
      expect(inside.code, inside.out).toBe(1)
      expect(inside.out).toContain("git clean")
      expect(fs.existsSync(insideDir)).toBe(false)
      // A --home that names a file is refused by name, with the file left alone.
      const file = h.home + ".txt"
      fs.writeFileSync(file, "not a folder\n")
      const notFolder = await run(file)
      expect(notFolder.code, notFolder.out).toBe(1)
      expect(notFolder.out).toContain("is not a folder")
      expect(fs.readFileSync(file, "utf8")).toBe("not a folder\n")
      ok(await run(h.home))
      expect(h.state().current.commit).toBe(commits.A)
      // With a build current, install only refreshes the launcher files; that runs from such a shell too.
      const refresh = await run(h.home, { OPENCODE_SESSION_ID: "ses_x" })
      ok(refresh)
      expect(refresh.out).toContain("updated the launcher files and wrappers only")
    },
    T,
  )

  test(
    "T-INSTALL-5 a database deleted after the first start: acf and apply refuse 'database missing'",
    async () => {
      const h = await prepared("install-deleted")
      ok(await h.run(["stop"]))
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(db(h) + suffix, { force: true })
      const run = await h.run(["run", "--help"])
      expect(run.code).toBe(1)
      expect(run.out).toContain("database missing")
      const apply = await h.run(["apply", "--yes"])
      expect(apply.code).toBe(1)
      expect(apply.out).toContain("database missing")
    },
    T,
  )
})

describe("prepare, apply and rollback", () => {
  test(
    "a release pair switches both ways; the database file and the clone are untouched (T-ROLL-1, T-GIT-1)",
    async () => {
      const h = await installed("switch")
      const head = git(c.root, "rev-parse", "HEAD")
      const branches = git(c.root, "branch", "--list")
      const status = git(c.root, "status", "--porcelain")
      const before = fs.statSync(db(h))
      const prep = await h.run(["prepare", "v1.0.0-acf.2"])
      ok(prep)
      expect(prep.out).not.toContain("not a release pair")
      expect(h.state().next.slot).toBe("b")
      const apply = await h.run(["apply", "--yes"])
      ok(apply)
      expect(h.state().current.commit).toBe(commits.B)
      expect(h.state().previous.commit).toBe(commits.A)
      expect(serves(h, "B").length).toBe(2) // the private test start and the switch
      ok(await h.run(["rollback", "--yes"]))
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.state().previous.commit).toBe(commits.B)
      const after = fs.statSync(db(h))
      expect(after.ino).toBe(before.ino)
      expect(after.birthtimeMs).toBe(before.birthtimeMs)
      expect(git(c.root, "rev-parse", "HEAD")).toBe(head)
      expect(git(c.root, "branch", "--list")).toBe(branches)
      expect(git(c.root, "status", "--porcelain")).toBe(status)
      const worktree = path.join(h.home, "slots", "b")
      expect(git(c.root, "worktree", "list", "--porcelain")).toContain(WIN ? worktree.replace(/\\/g, "/") : worktree)
    },
    T,
  )

  test(
    "T-GIT-3 any branch or commit prepares without a flag and prints the release-pair note; bad refs refuse",
    async () => {
      const h = await installed("refs")
      const branch = await h.run(["prepare", "dev", "--yes"])
      ok(branch)
      expect(branch.out).toContain("not a release pair")
      const commit = await h.run(["prepare", commits.B, "--yes"])
      ok(commit)
      expect(commit.out).toContain("not a release pair")
      const missing = await h.run(["prepare", "v9.9.9-acf.1"])
      expect(missing.code).toBe(1)
      expect(missing.out).toContain("fetch --tags")
      const dash = await h.run(["prepare", "--", "-x"])
      expect(dash.code).toBe(1)
      fs.writeFileSync(path.join(c.root, "fixture.json"), JSON.stringify({ name: "edited" }))
      try {
        const dirty = await h.run(["prepare", "HEAD", "--yes"])
        ok(dirty)
        expect(dirty.out).toContain("uncommitted changes")
      } finally {
        git(c.root, "checkout", "--", "fixture.json")
      }
    },
    T,
  )

  test(
    "T-GIT-2 a tracked change in the idle slot refuses before the previous build is dropped; an untracked file does not",
    async () => {
      const h = await prepared("dirty-slot")
      ok(await h.run(["apply", "--yes"]))
      const slotA = path.join(h.home, "slots", "a")
      fs.writeFileSync(path.join(slotA, "fixture.json"), JSON.stringify({ name: "edited" }))
      const refused = await h.run(["prepare", "dev", "--yes"])
      expect(refused.code).toBe(1)
      expect(refused.out).toContain("changes to tracked files")
      expect(h.state().previous.commit).toBe(commits.A)
      git(slotA, "checkout", "--", "fixture.json")
      fs.writeFileSync(path.join(slotA, "untracked.txt"), "x")
      ok(await h.run(["prepare", "dev", "--yes"]))
      expect(h.state().previous).toBeUndefined()
    },
    T,
  )

  test(
    "T-SLOT-1 a slot whose files changed under its record: acf and a switch refuse; the unchanged slot boots",
    async () => {
      const h = await prepared("slot-moved")
      const slotB = path.join(h.home, "slots", "b")
      const extra = path.join(slotB, "packages", "core", "src", "database", "migration", "20260301000000_added.ts")
      const gen = path.join(slotB, "packages", "core", "src", "database", "migration.gen.ts")
      const original = fs.readFileSync(gen, "utf8")
      fs.writeFileSync(extra, 'const migration = {\n  id: "20260301000000_added",\n}\n')
      fs.writeFileSync(gen, original.replace("export const migrations = [", 'import mx from "./migration/20260301000000_added.js"\nexport const migrations = [\n  mx,'))
      const apply = await h.run(["apply", "--yes"])
      expect(apply.code).toBe(1)
      expect(apply.out).toMatch(/changes to tracked files|migrat/)
      expect(h.state().current.commit).toBe(commits.A)
      fs.writeFileSync(gen, original)
      fs.rmSync(extra)
      git(slotB, "checkout", "--quiet", "--detach", commits.D)
      const moved = await h.run(["apply", "--yes"])
      expect(moved.code).toBe(1)
      expect(moved.out).toContain("run acf-update prepare again")
      git(slotB, "checkout", "--quiet", "--detach", commits.B)
      ok(await h.run(["apply", "--yes"]))
      // acf plans from the slot's files: a migration added at the same HEAD refuses; so does a moved HEAD.
      fs.writeFileSync(extra, 'const migration = {\n  id: "20260301000000_added",\n}\n')
      fs.writeFileSync(gen, original.replace("export const migrations = [", 'import mx from "./migration/20260301000000_added.js"\nexport const migrations = [\n  mx,'))
      const added = await h.run(["run", "--help"])
      expect(added.code).toBe(1)
      expect(added.out).toContain("20260301000000_added")
      fs.writeFileSync(gen, original)
      fs.rmSync(extra)
      ok(await h.run(["run", "--help"]))
      git(slotB, "checkout", "--quiet", "--detach", commits.D)
      const run = await h.run(["run", "--help"])
      expect(run.code).toBe(1)
      expect(run.out).toContain("run acf-update prepare again")
    },
    T,
  )
})

describe("migrations", () => {
  test(
    "T-MIG-1 a migrating build: refused without --migrate before anything stops; --migrate migrates; rollback then refuses by name",
    async () => {
      const h = await installed("migrate")
      const prep = await h.run(["prepare", "v1.1.0-acf.1"])
      ok(prep)
      expect(prep.out).toContain("apply --migrate is needed")
      const pid = registration(h).pid
      const refused = await h.run(["apply", "--yes"])
      expect(refused.code).toBe(1)
      expect(refused.out).toContain("run acf-update apply --migrate")
      expect(registration(h).pid).toBe(pid)
      expect(h.ledger()).toEqual(BASE)
      expect(h.state().pending).toBeUndefined()
      const applied = await h.run(["apply", "--migrate", "--yes"])
      ok(applied)
      expect(applied.out).toContain("20260201000000_three")
      expect(applied.out).toContain(`copy ${path.join(h.home, "data")} yourself`)
      expect(h.ledger()).toEqual(MORE)
      expect(h.sentinel()).toEqual(["kept"])
      expect(h.state().migrated[0]).toMatchObject({ by: commits.C, from: commits.A, ids: ["20260201000000_three"] })
      const stopsBefore = h.records_("service-stop").length
      const pidBefore = registration(h).pid
      const back = await h.run(["rollback", "--yes"])
      expect(back.code).toBe(1)
      expect(back.out).toContain(`acf-rollback cannot return to v1.0.0-acf.1 (${commits.A.slice(0, 10)})`)
      expect(back.out).toContain("in the update to v1.1.0-acf.1")
      // The older build is refused because it does not know the migrations, not because it could not start on them.
      expect(back.out).toContain("and v1.0.0-acf.1 does not know them.")
      expect(back.out).not.toContain("cannot open")
      expect(back.out).toContain("does not restore databases")
      expect(registration(h).pid).toBe(pidBefore)
      expect(h.records_("service-stop").length).toBe(stopsBefore)
      expect((await h.run(["status"])).out).toContain("acf-rollback cannot return to v1.0.0-acf.1")
      ok(await h.run(["run", "models"]))
      expect(h.records_("client").at(-1).name).toBe("C")
    },
    T,
  )

  test(
    "T-MIG-2 a --migrate target that fails after migrating: the old build is not started; fix forward retries (T-GUARD-1, T-GUARD-3)",
    async () => {
      const h = await installed("migrate-fail")
      ok(await h.run(["prepare", "v1.1.0-acf.1"]))
      h.setControl({ C: { serve: "exit-after-migrate", startTimeout: 4000 } })
      const servesOfA = serves(h, "A").length
      const failed = await h.run(["apply", "--migrate", "--yes"])
      expect(failed.code, failed.out).toBe(3)
      expect(failed.out).toContain("fix forward")
      expect(failed.out).toContain("and the build you had does not know them; fix forward")
      expect(failed.out).not.toContain("cannot open")
      expect(serves(h, "A").length).toBe(servesOfA)
      expect(h.state().pending.phase).toBe("stopped-held")
      expect(h.ledger()).toEqual(MORE)
      expect(registration(h)).toBeUndefined()
      const run = await h.run(["run", "--help"])
      expect(run.code).toBe(1)
      const other = await h.run(["rollback", "--yes"])
      expect(other.code).toBe(3)
      expect(h.state().pending.phase).toBe("stopped-held")
      expect(serves(h, "A").length).toBe(servesOfA)
      h.setControl({})
      ok(await h.run(["apply", "--migrate", "--yes"]))
      expect(h.state().current.commit).toBe(commits.C)
      expect(h.state().migrated.length).toBe(1)
      expect(h.sentinel()).toEqual(["kept"])
    },
    T,
  )

  test(
    "T-MIG-3 --migrate never runs against a newer ledger, never on rollback; acf never migrates",
    async () => {
      const h = await installed("migrate-never")
      ok(await h.run(["prepare", "v1.1.0-acf.1"]))
      expect((await h.run(["rollback", "--migrate"])).out).toContain("does not accept --migrate")
      ok(await h.run(["stop"]))
      writeLedger(h, (handle) => handle.query("INSERT INTO migration VALUES ('20260101000009_elsewhere', 1)").run())
      const refused = await h.run(["apply", "--migrate", "--yes"])
      expect(refused.code).toBe(1)
      expect(refused.out).toContain("20260101000009_elsewhere")
      const run = await h.run(["run", "--help"])
      expect(run.code).toBe(1)
      expect(run.out).toContain("20260101000009_elsewhere")
      expect(h.ledger()).toContain("20260101000009_elsewhere")
      expect(h.ledger()).not.toContain("20260201000000_three")
    },
    T,
  )

  test(
    "T-MIG-4 a data copy made before apply --migrate, put back: acf-rollback still refuses; prepare and apply of the earlier release open it",
    async () => {
      const h = await installed("migrate-restore")
      ok(await h.run(["prepare", "v1.1.0-acf.1"]))
      ok(await h.run(["stop"]))
      const copy = path.join(h.home, "..", "migrate-restore-data")
      fs.cpSync(path.join(h.home, "data"), copy, { recursive: true })
      ok(await h.run(["apply", "--migrate", "--yes"]))
      expect(h.ledger()).toEqual(MORE)
      // Data written after the update, which putting the copy back loses.
      ok(await h.run(["stop"]))
      writeLedger(h, (handle) => handle.query("INSERT INTO sentinel (value) VALUES ('after')").run())
      // Without the copy back, preparing the earlier release changes nothing.
      const early = await h.run(["prepare", "v1.0.0-acf.1", "--yes"])
      expect(early.code, early.out).toBe(1)
      expect(early.out).toContain("nothing was changed")
      expect(h.state().previous.commit).toBe(commits.A)
      fs.rmSync(path.join(h.home, "data"), { recursive: true, force: true })
      fs.cpSync(copy, path.join(h.home, "data"), { recursive: true })
      expect(h.ledger()).toEqual(BASE)
      // acf-rollback goes by the migration the launcher recorded, not by the database.
      const back = await h.run(["rollback", "--yes"])
      expect(back.code, back.out).toBe(1)
      expect(back.out).toContain("acf-rollback cannot return to v1.0.0-acf.1")
      // The current build would migrate the copy: acf refuses rather than start it.
      const run = await h.run(["run", "models"])
      expect(run.code, run.out).toBe(1)
      expect(registration(h)).toBeUndefined()
      expect(h.ledger()).toEqual(BASE)
      const prep = await h.run(["prepare", "v1.0.0-acf.1", "--yes"])
      ok(prep)
      expect(prep.out).toContain("Database: this build opens it as it is; v1.1.0-acf.1")
      expect(prep.out).toContain("so once you apply, acf-rollback cannot return to it")
      expect(prep.out).not.toContain("both ways")
      ok(await h.run(["apply", "--yes"]))
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.ledger()).toEqual(BASE)
      expect(h.sentinel()).toEqual(["kept"])
      ok(await h.run(["run", "models"]))
      expect(h.records_("client").at(-1).name).toBe("A")
      // Going forward again needs the migration again: acf-rollback to the migrating build refuses.
      const forward = await h.run(["rollback", "--yes"])
      expect(forward.code, forward.out).toBe(1)
      expect(forward.out).toContain("would migrate")
      expect(h.ledger()).toEqual(BASE)
      // A later build with the same migrations opens the database, but the launcher keeps its record of the migration
      // made from v1.0.0-acf.1: prepare promises no way back to it, and acf-rollback refuses by that record.
      const later = await h.run(["prepare", "v1.0.0-acf.2", "--yes"])
      ok(later)
      expect(later.out).toContain("acf-rollback will not return to v1.0.0-acf.1")
      expect(later.out).not.toContain("both ways")
      ok(await h.run(["apply", "--yes"]))
      const refused = await h.run(["rollback", "--yes"])
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain("acf-rollback cannot return to v1.0.0-acf.1")
    },
    T,
  )

  test(
    "T-GUARD-2 the ledger changed by another program while the service is stopped: refused before start; the fallback refuses too",
    async () => {
      const h = await prepared("guard-stopped")
      const point = pause(h, "switch-stopped")
      const child = h.start(["apply", "--yes"])
      await point.reached()
      writeLedger(h, (handle) => handle.query("INSERT INTO migration VALUES ('20260101000009_elsewhere', 1)").run())
      const servesBefore = serves(h).length
      point.release()
      expect(await child.exited).toBe(3)
      expect(serves(h).length).toBe(servesBefore)
      expect(registration(h)).toBeUndefined()
      expect(h.state().pending.phase).toBe("stopped-held")
      writeLedger(h, (handle) => handle.query("DELETE FROM migration WHERE id = '20260101000009_elsewhere'").run())
      const recovered = await h.run(["apply", "--yes"])
      ok(recovered)
      expect(recovered.out).toContain("Recovered")
      expect(h.state().pending).toBeUndefined()
    },
    T,
  )
})

describe("disk", () => {
  test(
    "T-DISK-1 prepare with little free disk notes it and goes on; with room it says nothing",
    async () => {
      const h = await installed("disk")
      fs.mkdirSync(h.hooks, { recursive: true })
      // Both figures are stood in, so the contrast does not depend on the runner's disk.
      fs.writeFileSync(path.join(h.hooks, "free-bytes"), String(1024 ** 4))
      const roomy = await h.run(["prepare", "v1.0.0-acf.2"])
      ok(roomy)
      expect(roomy.out).not.toContain("GB is free")
      // The ordinary prepare of a release pair says both ways.
      expect(roomy.out).toContain("it can switch both ways")
      // Between a slot and a slot plus Bun's cache: the note comes, since a first install fills the cache too.
      fs.writeFileSync(path.join(h.hooks, "free-bytes"), String((WIN ? 3 : 1) * 1024 ** 3))
      const middle = await h.run(["prepare", "v1.0.0-acf.2", "--yes"])
      ok(middle)
      expect(middle.out).toContain(`${WIN ? "3.0" : "1.0"} GB is free`)
      expect(middle.out).toContain("when that cache does not yet hold the packages")
      fs.writeFileSync(path.join(h.hooks, "free-bytes"), String(64 * 1024 ** 2))
      try {
        const low = await h.run(["prepare", "dev", "--yes"])
        ok(low)
        expect(low.out).toContain("0.1 GB is free")
        expect(h.state().next.commit).toBe(commits.D)
      } finally {
        fs.rmSync(path.join(h.hooks, "free-bytes"), { force: true })
      }
    },
    T,
  )
})

describe("Bun versions", () => {
  test(
    "T-BUN-2 a later Bun of the same major runs a build that declares an earlier one, with a note; an earlier Bun or another major is refused",
    async () => {
      const h = await installed("bun-range")
      const equal = await h.run(["prepare", "v1.0.0-acf.2"])
      ok(equal)
      expect(equal.out).not.toContain("declares Bun")
      for (const name of ["patch", "minor"]) {
        const version = BUNS[name]
        if (!version) continue
        const prep = await h.run(["prepare", `bun-${name}`, "--yes"])
        ok(prep)
        expect(prep.out).toContain(`declares Bun ${version}; the launcher runs Bun ${Bun.version}`)
        const applied = await h.run(["apply", "--yes"])
        ok(applied)
        expect(applied.out).toContain(`declares Bun ${version}`)
        expect(h.state().current.ref).toBe(`bun-${name}`)
        const run = await h.run(["run", "models"])
        ok(run)
        expect(run.out).not.toContain("needs Bun")
      }
      for (const name of ["newer", "major", "zero"]) {
        const version = BUNS[name]
        if (!version) continue
        const before = JSON.stringify(h.state())
        const prep = await h.run(["prepare", `bun-${name}`, "--yes"])
        expect(prep.code, prep.out).toBe(1)
        expect(prep.out).toContain(`needs Bun ${version} or a later`)
        expect(prep.out).toContain(`is ${Bun.version}`)
        expect(JSON.stringify(h.state())).toBe(before)
      }
    },
    T,
  )
})

describe("start failures and readiness", () => {
  test(
    "T-START-1 a candidate that reports failure: stopped; the old build runs and is ready before the record clears",
    async () => {
      const h = await prepared("start-500")
      h.setControl({ B: { serve: "fail", startTimeout: 4000 } })
      const result = await h.run(["apply", "--yes"])
      expect(result.code, result.out).toBe(2)
      expect(result.out).toContain("running the build you had")
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.state().pending).toBeUndefined()
      const reg = registration(h)
      expect(serves(h, "A").at(-1).pid).toBe(reg.pid)
    },
    T,
  )

  test(
    "T-START-2 a candidate whose start times out while it keeps booting is stopped before the old build starts",
    async () => {
      const h = await prepared("start-slow")
      h.setControl({ B: { serve: "never", startTimeout: 3000 } })
      const result = await h.run(["apply", "--yes"])
      expect(result.code, result.out).toBe(2)
      const b = serves(h, "B").at(-1)
      expect(registration(h).pid).not.toBe(b.pid)
      expect(serves(h, "A").at(-1).pid).toBe(registration(h).pid)
    },
    T,
  )

  test(
    "T-START-3 the candidate fails and then the old build's own start fails: held, exit 3, nothing else started",
    async () => {
      const h = await prepared("start-both")
      const point = pause(h, "switch-starting")
      const child = h.start(["apply", "--yes"])
      await point.reached()
      expect(h.state().current.commit).toBe(commits.A) // the target is not current while it starts
      expect(h.state().pending.phase).toBe("starting")
      h.setControl({ B: { serve: "fail", startTimeout: 4000 }, A: { serve: "fail", startTimeout: 4000 } })
      point.release()
      expect(await child.exited).toBe(3)
      expect(h.state().pending.phase).toBe("stopped-held")
      expect(h.state().current.commit).toBe(commits.A)
      expect(registration(h)).toBeUndefined()
    },
    T,
  )

  test(
    "T-READY-1 a service that answers 503 before 200 is ready once it settles",
    async () => {
      const h = await prepared("ready-pause")
      h.setControl({ B: { serve: "pause:2500" } })
      ok(await h.run(["apply", "--yes"]))
      expect(h.state().current.commit).toBe(commits.B)
    },
    T,
  )

  test(
    "T-READY-2 a first 200 is not readiness: a service that fails during the quiet period is not committed",
    async () => {
      const h = await prepared("ready-flap")
      h.setControl({ B: { serve: "flap:3" } })
      const result = await h.run(["apply", "--yes"])
      expect(result.code, result.out).toBe(2)
      expect(h.state().current.commit).toBe(commits.A)
    },
    T,
  )

  test(
    "T-READY-3 at the limit, commit only on a fresh 200: a service that stops answering ready is not committed",
    async () => {
      const h = await prepared("ready-stall")
      h.setControl({ B: { serve: "stall:3" } })
      const result = await h.run(["apply", "--yes"])
      expect(result.code, result.out).toBe(2)
      expect(h.state().current.commit).toBe(commits.A)
    },
    T,
  )
})

describe("identification and stopping", () => {
  test(
    "T-STOP-2/3 a registration naming another live process refuses with no stop; a dead one with unchanged content is removed",
    async () => {
      const h = await installed("stop-foreign")
      ok(await h.run(["stop"]))
      const file = path.join(h.home, "state", "opencode", "service-local.json")
      const other = bystander()
      fs.writeFileSync(file, JSON.stringify({ id: "x", version: "local", url: "http://127.0.0.1:9", pid: other.pid, password: "p" }))
      const stops = h.records_("service-stop").length
      const refused = await h.run(["stop"])
      expect(refused.code).toBe(1)
      expect(refused.out).toContain("not this home's ACF service")
      expect(h.records_("service-stop").length).toBe(stops)
      expect(other.alive()).toBe(true)
      ok(await h.run(["prepare", "v1.0.0-acf.2"]))
      const apply = await h.run(["apply", "--yes"])
      expect(apply.code).toBe(1)
      expect(h.state().pending).toBeUndefined()
      expect(other.alive()).toBe(true)
      other.end()
      fs.writeFileSync(file, JSON.stringify({ id: "x", version: "local", url: "http://127.0.0.1:9", pid: 4_000_000, password: "p" }))
      const stale = await h.run(["stop"])
      ok(stale)
      expect(stale.out).toContain("Removed an old service registration")
      expect(stale.out).toContain("not running")
      expect(fs.existsSync(file)).toBe(false)
    },
    T,
  )

  test(
    "T-STOP-4 no registration while a service of this home runs: refused",
    async () => {
      const h = await installed("stop-unregistered")
      h.setControl({ "*": { noSelfCheck: true } })
      const pid = registration(h).pid
      fs.rmSync(path.join(h.home, "state", "opencode", "service-local.json"))
      const refused = await h.run(["stop"])
      expect(refused.code).toBe(1)
      expect(refused.out).toContain("not registered")
      process.kill(pid)
    },
    T,
  )

  test(
    "T-STOP-5 acf-update stop during an interrupted switch stops an identified service of this home; an unidentified one is refused; acf refuses OpenCode's own stop then",
    async () => {
      const h = await prepared("stop-pending")
      const clear = exitAt(h, "switch-admitted")
      expect((await h.run(["apply", "--yes"])).code).toBe(137)
      clear()
      writeLedger(h, (handle) => handle.query("INSERT INTO migration VALUES ('20260101000009_elsewhere', 1)").run())
      expect((await h.run(["run", "--help"])).code).toBe(1)
      const native = await h.run(["run", "service", "stop"])
      expect(native.code, native.out).toBe(1)
      expect(native.out).toContain("acf-update stop")
      const stopped = await h.run(["stop"])
      ok(stopped)
      expect(registration(h)).toBeUndefined()
      const file = path.join(h.home, "state", "opencode", "service-local.json")
      const other = bystander()
      fs.writeFileSync(file, JSON.stringify({ id: "x", version: "local", url: "http://127.0.0.1:9", pid: other.pid, password: "p" }))
      const stops = h.records_("service-stop").length
      expect((await h.run(["stop"])).code).toBe(1)
      expect(h.records_("service-stop").length).toBe(stops)
      expect(other.alive()).toBe(true)
      other.end()
      fs.rmSync(file)
    },
    T,
  )

  test(
    "T-ID-1 the service replaced during the wait: nothing is stopped",
    async () => {
      const h = await prepared("id-replaced")
      const point = pause(h, "switch-admitted")
      const child = h.start(["apply", "--yes"])
      await point.reached()
      await h.stopAll()
      expect(startSlotService(h, "a")).toBe(0)
      const replaced = registration(h)
      const stops = h.records_("service-stop").length
      point.release()
      expect(await child.exited).toBe(1)
      expect(h.records_("service-stop").length).toBe(stops)
      expect(registration(h).pid).toBe(replaced.pid)
      expect(h.state().pending).toBeUndefined()
    },
    T,
  )

  test(
    "T-ID-2 a registration that appears between the stop and the start: held, no service start",
    async () => {
      const h = await prepared("id-appears")
      const point = pause(h, "switch-stopped")
      const child = h.start(["apply", "--yes"])
      await point.reached()
      expect(startSlotService(h, "a")).toBe(0)
      const appeared = registration(h)
      const starts = h.records_("service-start").filter((item) => item.name === "B").length
      point.release()
      expect(await child.exited).toBe(3)
      expect(h.records_("service-start").filter((item) => item.name === "B").length).toBe(starts)
      expect(registration(h).pid).toBe(appeared.pid)
      expect(h.state().pending.phase).toBe("stopped-held")
    },
    T,
  )
})

describe("windows at the door, locks and interrupted switches", () => {
  test(
    "T-ADMIT-1 a window opening when the switch starts is waited for; one opening during the switch opens on the committed build",
    async () => {
      const h = await prepared("admit")
      const hold = path.join(h.home, "..", "hold")
      fs.writeFileSync(hold, "")
      // Paused after it read the selection and before its process exists: it still holds the door.
      const opening = pause(h, "run-spawning")
      const early = h.start(["run", "C:\\x"], { env: { ACF_FIXTURE_HOLD: hold } })
      await opening.reached()
      const switching = pause(h, "switch-admitted")
      const apply = h.start(["apply", "--yes"])
      await Bun.sleep(1500)
      expect(fs.existsSync(path.join(h.hooks, "switch-admitted.reached"))).toBe(false)
      opening.release()
      await switching.reached()
      const late = h.start(["run", "C:\\y"])
      await Bun.sleep(1500)
      expect(h.records_("client").filter((item) => item.args?.[0] === "C:\\y").length).toBe(0)
      switching.release()
      await Bun.sleep(2000)
      expect(h.state().current.commit).toBe(commits.A)
      fs.rmSync(hold)
      expect(await apply.exited).toBe(0)
      expect(await late.exited).toBe(0)
      expect(await early.exited).toBe(0)
      const clients = h.records_("client")
      expect(clients.find((item) => item.args?.[0] === "C:\\x").name).toBe("A")
      expect(clients.find((item) => item.args?.[0] === "C:\\y").name).toBe("B")
    },
    T,
  )

  test(
    "T-LOCK two switches at once: the second refuses; a killed holder releases; acf runs while prepare does",
    async () => {
      const h = await prepared("lock")
      const point = pause(h, "switch-admitted")
      const first = h.start(["apply", "--yes"])
      await point.reached()
      const second = await h.run(["apply", "--yes"])
      expect(second.code).toBe(1)
      expect(second.out).toContain("another launcher command is running")
      first.kill()
      await first.exited
      point.release()
      const recovered = await h.run(["apply", "--yes"])
      ok(recovered)
      expect(recovered.out).toContain("Nothing had been stopped")
      ok(await h.run(["apply", "--yes"]))
      const preparing = pause(h, "prepare-installed")
      const prep = h.start(["prepare", "dev", "--yes"])
      await preparing.reached()
      ok(await h.run(["run", "--help"]))
      preparing.release()
      expect(await prep.exited).toBe(0)
    },
    T,
  )

  test(
    "T-PEND a kill after the stop: acf refuses, status changes nothing, apply recovers; a kill after the candidate is ready: recovery stops it",
    async () => {
      const h = await prepared("pending")
      const clear = exitAt(h, "switch-stopped")
      expect((await h.run(["apply", "--yes"])).code).toBe(137)
      clear()
      const run = await h.run(["run", "--help"])
      expect(run.code).toBe(1)
      expect(run.out).toContain("interrupted")
      expect((await h.run(["stop"])).out).toContain("not running")
      const before = fs.readFileSync(path.join(h.home, "launcher", "state.json"), "utf8")
      const status = await h.run(["status"])
      ok(status)
      expect(status.out).toContain("interrupted apply")
      expect(fs.readFileSync(path.join(h.home, "launcher", "state.json"), "utf8")).toBe(before)
      const recovered = await h.run(["apply", "--yes"])
      ok(recovered)
      expect(recovered.out).toContain("Recovered")
      ok(await h.run(["run", "--help"]))
      ok(await h.run(["stop"]))

      const clear2 = exitAt(h, "switch-ready")
      expect((await h.run(["apply", "--yes"])).code).toBe(137)
      clear2()
      expect(registration(h)).toBeDefined()
      ok(await h.run(["apply", "--yes"]))
      expect(registration(h)).toBeUndefined()
      expect(h.state().pending).toBeUndefined()
      expect(h.state().current.commit).toBe(commits.A)

      ok(await h.run(["run", "--help"]))
      startSlotService(h, "a")
      const clear3 = exitAt(h, "switch-admitted")
      expect((await h.run(["apply", "--yes"])).code).toBe(137)
      clear3()
      await h.stopAll()
      expect(startSlotService(h, "a")).toBe(0)
      const held = await h.run(["apply", "--yes"])
      expect(held.code).toBe(3)
      expect(h.state().pending).toBeDefined()
    },
    T,
  )

  test(
    "T-BUSY running or unknown sessions ask; with no terminal and no --yes the switch refuses and nothing changes",
    async () => {
      const h = await prepared("busy")
      const pid = registration(h).pid
      h.setControl({ A: { active: ["ses_1"] } })
      const busy = await h.run(["apply"])
      expect(busy.code).toBe(1)
      expect(busy.out).toContain("1 session is running")
      expect(registration(h).pid).toBe(pid)
      expect(h.state().pending).toBeUndefined()
      h.setControl({ A: { active: "bad" } })
      const unknown = await h.run(["apply"])
      expect(unknown.code).toBe(1)
      expect(unknown.out).toContain("ACF did not say whether sessions are running")
      ok(await h.run(["apply", "--yes"]))
    },
    T,
  )

  test(
    "T-SHELL-1 apply and rollback refuse inside an OpenCode shell; prepare runs",
    async () => {
      const h = await installed("shell")
      const env = { OPENCODE_SESSION_ID: "ses_x" }
      ok(await h.run(["prepare", "v1.0.0-acf.2"], { env }))
      for (const marker of [env, { OPENCODE: "1" }] as Record<string, string>[]) {
        const refused = await h.run(["apply", "--yes"], { env: marker })
        expect(refused.code, refused.out).toBe(1)
        expect(refused.out).toContain("would interrupt the switch part-way")
        expect(h.state().current.commit).toBe(commits.A)
      }
      ok(await h.run(["apply", "--yes"]))
      expect(h.state().current.commit).toBe(commits.B)
      const back = await h.run(["rollback", "--yes"], { env })
      expect(back.code, back.out).toBe(1)
      expect(back.out).toContain("would interrupt the switch part-way")
      ok(await h.run(["rollback", "--yes"]))
      expect(h.state().current.commit).toBe(commits.A)
    },
    T,
  )
})

describe("environment and settings", () => {
  test(
    "T-ENV-1 ambient location variables never reach OpenCode; T-SMOKE-1 the private start sees no project, config or provider variables",
    async () => {
      const ambient: Record<string, string> = {
        XDG_DATA_HOME: "C:\\elsewhere",
        OPENCODE_CONFIG_CONTENT: "{}",
        OPENCODE_SERVICE_FILE: "C:\\other\\service-local.json",
        ANTHROPIC_API_KEY: "secret",
        [WIN ? "opencode_config" : "OPENCODE_CONFIG"]: "C:\\x.json",
      }
      const h = track(home("env", ambient))
      fs.writeFileSync(path.join(h.home, "..", "opencode.json"), "{}")
      fs.mkdirSync(path.join(h.home, "..", ".opencode"), { recursive: true })
      ok(await h.install(c, "v1.0.0-acf.1"))
      const records = serves(h, "A")
      const smoke = records.find((item) => item.env.OPENCODE_TEST_HOME?.includes("smoke-"))
      const live = records.find((item) => !item.env.OPENCODE_TEST_HOME)
      // Every variable name the process saw (the fixture records values only for the variables tests read).
      const keys = (item: { names: string[] }) => item.names.map((key) => key.toUpperCase())
      expect(live.env.XDG_DATA_HOME).toBe(path.join(h.home, "data"))
      expect(live.env.OPENCODE_DB).toBe(db(h))
      expect(keys(live)).toContain("ANTHROPIC_API_KEY")
      for (const name of ["OPENCODE_CONFIG", "OPENCODE_SERVICE_FILE"]) expect(keys(live)).not.toContain(name)
      // The user's own inline document is not a location variable: it is kept (T-REG-5), here unchanged.
      expect(live.env.OPENCODE_CONFIG_CONTENT).toBe("{}")
      expect(smoke.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1")
      expect(smoke.env.OPENCODE_DISABLE_CLAUDE_CODE).toBe("1")
      expect(keys(smoke)).not.toContain("ANTHROPIC_API_KEY")
      expect(keys(smoke)).not.toContain("OPENCODE_CONFIG_CONTENT")
      expect(smoke.env.OPENCODE_DB.startsWith(path.join(h.home, "tmp"))).toBe(true)
      expect(fs.readdirSync(path.join(h.home, "tmp"))).toEqual([])
    },
    T,
  )

  test(
    "T-ENV-2/3 saved settings that move ACF's folders refuse; an unrelated name does not; an edit during the wait refuses before start",
    async () => {
      const h = await prepared("settings")
      const original = fs.readFileSync(settingsFile(h), "utf8")
      const withEnv = (env: Record<string, string>) => JSON.stringify({ ...JSON.parse(original), env })
      fs.writeFileSync(settingsFile(h), withEnv({ OPENCODE_DB: "C:\\other.db" }))
      expect((await h.run(["run", "--help"])).out).toContain("would move ACF's folders")
      expect((await h.run(["apply", "--yes"])).code).toBe(1)
      fs.writeFileSync(settingsFile(h), "{ not json")
      expect((await h.run(["run", "--help"])).code).toBe(1)
      fs.writeFileSync(settingsFile(h), withEnv({ FOO: "bar" }))
      ok(await h.run(["run", "--help"]))
      fs.writeFileSync(settingsFile(h), original)
      const point = pause(h, "switch-admitted")
      const child = h.start(["apply", "--yes"])
      await point.reached()
      fs.writeFileSync(settingsFile(h), withEnv({ XDG_DATA_HOME: "C:\\elsewhere" }))
      const starts = h.records_("service-start").filter((item) => item.name === "B").length
      point.release()
      expect(await child.exited).toBe(3)
      expect(h.records_("service-start").filter((item) => item.name === "B").length).toBe(starts)
      // A matching ledger alone never clears the record: the binding checks must pass too.
      const held = await h.run(["apply", "--yes"])
      expect(held.code, held.out).toBe(3)
      expect(h.state().pending).toBeDefined()
      fs.writeFileSync(settingsFile(h), original)
      ok(await h.run(["apply", "--yes"]))
      expect(h.state().pending).toBeUndefined()
    },
    T,
  )

  test(
    "T-ENV-4 a data folder that is a junction or link refuses",
    async () => {
      const h = await installed("junction")
      ok(await h.run(["stop"]))
      const data = path.join(h.home, "data")
      fs.renameSync(data, data + "-real")
      fs.symlinkSync(data + "-real", data, WIN ? "junction" : "dir")
      const run = await h.run(["run", "--help"])
      expect(run.code).toBe(1)
      expect(run.out).toContain("link or junction")
      if (WIN) fs.rmdirSync(data) // removes the junction, never its target
      else fs.unlinkSync(data)
      fs.renameSync(data + "-real", data)
      ok(await h.run(["run", "--help"]))
    },
    T,
  )

  test(
    "T-STATUS-1 install and status print the config folder and files, the isc.jsonc path and the console.launcher value; status writes nothing",
    async () => {
      const h = await installed("status")
      const config = path.join(h.home, "config", "opencode")
      // SQLite's own reader side files (-wal, -shm) may appear beside the database; status changes nothing else.
      const listing = () =>
        fs
          .readdirSync(h.home, { recursive: true })
          .map(String)
          .filter((item) => !/acf\.db-(wal|shm)$/.test(item))
          .sort()
          .join("|")
      const check = async (files: string[], expected: string) => {
        for (const name of ["opencode.json", "opencode.jsonc"]) fs.rmSync(path.join(config, name), { force: true })
        for (const name of files) fs.writeFileSync(path.join(config, name), "{}")
        const before = listing()
        const state = fs.readFileSync(path.join(h.home, "launcher", "state.json"), "utf8")
        const result = await h.run(["status"])
        ok(result)
        expect(result.out).toContain(`Configuration folder: ${config}`)
        expect(result.out).toContain(expected)
        expect(result.out).toContain(path.join(config, "isc.jsonc"))
        const line = result.out.split("\n").find((item) => item.trim().startsWith("["))!
        const argv = JSON.parse(line.trim())
        expect(argv[0]).toBe(process.execPath)
        expect(argv.filter((item: string) => item === "{folder}").length).toBe(1)
        expect(argv.filter((item: string) => item === "{session}").length).toBe(1)
        expect(argv).toContain(path.join(h.home, "launcher", "launcher.ts"))
        expect(listing()).toBe(before)
        expect(fs.readFileSync(path.join(h.home, "launcher", "state.json"), "utf8")).toBe(state)
      }
      await check([], "save acf/config/opencode.example.jsonc")
      await check(["opencode.jsonc"], "config files there: opencode.jsonc")
      await check(["opencode.json"], "config files there: opencode.json")
      await check(["opencode.json", "opencode.jsonc"], "config files there: opencode.json, opencode.jsonc")
    },
    T,
  )
})

describe("run and wrappers", () => {
  test(
    "T-RUN-1/2 OpenCode runs in the caller's folder with its arguments unchanged; exit codes pass through",
    async () => {
      const h = await installed("run")
      const caller = path.join(h.home, "..")
      const args = async (...list: string[]) => {
        ok(await h.run(["run", ...list], { env: { ACF_CALLER_CWD: caller } }))
        const record = h.records_("client").at(-1)
        expect(fs.realpathSync(record.cwd)).toBe(fs.realpathSync(caller))
        return record.args
      }
      expect(await args()).toEqual([])
      expect(await args(".")).toEqual(["."])
      expect(await args("models")).toEqual(["models"])
      ok(await h.run(["run", "--help"], { env: { ACF_CALLER_CWD: caller } }))
      expect(h.records_("help").at(-1).args).toEqual(["--help"])
      expect(await args("./x")).toEqual(["./x"])
      h.setControl({ A: { clientExit: 7 } })
      expect((await h.run(["run", "models"])).code).toBe(7)
      h.setControl({})
      // The console's form passes unchanged too; OpenCode reads its folder from the caller's folder and changes to it
      // before it starts any service, so a missing folder is OpenCode's to report.
      fs.mkdirSync(path.join(caller, "relative"), { recursive: true })
      expect(await args("relative", "--session", "ses_abc")).toEqual(["relative", "--session", "ses_abc"])
      expect(await args("missing-folder", "--session", "ses_abc")).toEqual(["missing-folder", "--session", "ses_abc"])
      // The folder acf was started from must exist: it is OpenCode's working folder, and no other is substituted.
      const clients = h.records_("client").length
      const gone = await h.run(["run", "models"], { env: { ACF_CALLER_CWD: path.join(caller, "gone") } })
      expect(gone.code, gone.out).toBe(1)
      expect(gone.out).toContain("is not an existing folder")
      expect(h.records_("client").length).toBe(clients)
    },
    T,
  )

  test.if(WIN)(
    "T-WRAP acf.cmd from a folder with spaces and non-ASCII letters; acf-rollback.cmd keeps its exit code without pausing",
    async () => {
      const h = await installed("wrap")
      const folder = path.join(h.home, "..", "a folder é")
      fs.mkdirSync(folder)
      const cmd = (file: string, args: string[] = [], env: Record<string, string> = {}) =>
        Bun.spawnSync({ cmd: ["cmd.exe", "/d", "/c", file, ...args], cwd: folder, env: { ...h.env, ...env } })
      expect(cmd(path.join(h.home, "acf.cmd")).exitCode).toBe(0)
      // OpenCode's arguments pass unchanged (none here); it runs in the folder the wrapper was started from.
      const client = h.records_("client").at(-1)
      expect(client.args).toEqual([])
      expect(fs.realpathSync(client.cwd)).toBe(fs.realpathSync(folder))
      const rollback = cmd(path.join(h.home, "acf-rollback.cmd"), [], { ACF_NO_PAUSE: "1" })
      expect(rollback.exitCode).toBe(1)
      expect(rollback.stderr.toString()).toContain("no previous build")
    },
    T,
  )
})

describe("review fixes", () => {
  const regFile = (h: Home) => path.join(h.home, "state", "opencode", "service-local.json")

  test(
    "T-LIFE-1 OpenCode's own service commands go to OpenCode unchanged; acf-update stop is the identified stop and stops nothing it cannot identify",
    async () => {
      const h = await installed("lifecycle")
      const stops = () => h.records_("service-stop").length
      ok(await h.run(["run", "service", "stop", "--help"]))
      expect(h.records_("help").length).toBe(1)
      ok(await h.run(["run", "service", "restart"]))
      expect(h.records_("service-restart").length).toBe(1)
      expect(registration(h)).toBeDefined()
      ok(await h.run(["run", "run", "--", "Please", "document", "service", "stop"]))
      expect(h.records_("client").at(-1).args).toEqual(["run", "--", "Please", "document", "service", "stop"])
      const s0 = stops()
      ok(await h.run(["run", "service", "stop"]))
      expect(stops()).toBe(s0 + 1)
      expect(registration(h)).toBeUndefined()
      ok(await h.run(["run", "service", "set", "port", "28999"]))
      expect(h.records_("service-set").length).toBe(1)
      // acf-update stop: strict arguments; a foreign registration is refused with nothing stopped.
      expect((await h.run(["stop", "now"])).code).toBe(1)
      expect((await h.run(["stop"])).out).toContain("not running")
      const other = bystander()
      fs.writeFileSync(regFile(h), JSON.stringify({ id: "x", version: "local", url: "http://127.0.0.1:9", pid: other.pid, password: "p" }))
      const s1 = stops()
      const refused = await h.run(["stop"])
      expect(refused.code, refused.out).toBe(1)
      expect(stops()).toBe(s1)
      expect(other.alive()).toBe(true)
      other.end()
      fs.rmSync(regFile(h))
    },
    T,
  )
  test(
    "T-STATE-1 a stale registration reached through a redirected state folder is left as it is",
    async () => {
      const h = await installed("state-link")
      ok(await h.run(["stop"]))
      const state = path.join(h.home, "state", "opencode")
      const elsewhere = path.join(h.home, "..", "elsewhere-state")
      fs.renameSync(state, elsewhere)
      fs.symlinkSync(elsewhere, state, WIN ? "junction" : "dir")
      const stale = JSON.stringify({ id: "old", version: "local", url: "http://127.0.0.1:9", pid: 4_000_000, password: "p" })
      fs.writeFileSync(path.join(elsewhere, "service-local.json"), stale)
      try {
        const refused = await h.run(["stop"])
        expect(refused.code, refused.out).toBe(1)
        expect(refused.out).toContain("link or junction")
        expect(fs.readFileSync(path.join(elsewhere, "service-local.json"), "utf8")).toBe(stale)
      } finally {
        if (WIN) fs.rmdirSync(state)
        else fs.unlinkSync(state)
        fs.renameSync(elsewhere, state)
        fs.rmSync(path.join(state, "service-local.json"), { force: true })
      }
    },
    T,
  )

  test(
    "T-FALLBACK-1 a launcher killed once the build you had is ready again: recovery clears only if its slot still holds",
    async () => {
      const h = await prepared("fallback-ready")
      h.setControl({ B: { serve: "fail", startTimeout: 4000 } })
      const clear = exitAt(h, "fallback-ready")
      expect((await h.run(["apply", "--yes"])).code).toBe(137)
      clear()
      expect(h.state().pending.fallback).toBe(true)
      const slotA = path.join(h.home, "slots", "a")
      git(slotA, "checkout", "--quiet", "--detach", commits.D)
      const held = await h.run(["apply", "--yes"])
      expect(held.code, held.out).toBe(3)
      expect(held.out).toContain("the build you had runs")
      expect(h.state().pending).toBeDefined()
      git(slotA, "checkout", "--quiet", "--detach", commits.A)
      const recovered = await h.run(["apply", "--yes"])
      ok(recovered)
      expect(recovered.out).toContain("the build you had")
      expect(h.state().pending).toBeUndefined()
      expect(h.state().current.commit).toBe(commits.A)
    },
    T,
  )

  test(
    "T-HELD-2 a held rollback whose current build can start is not given a replacement; running it again recovers",
    async () => {
      const h = await prepared("held-rollback")
      ok(await h.run(["apply", "--yes"]))
      const original = fs.readFileSync(settingsFile(h), "utf8")
      const point = pause(h, "switch-admitted")
      const child = h.start(["rollback", "--yes"])
      await point.reached()
      fs.writeFileSync(settingsFile(h), JSON.stringify({ ...JSON.parse(original), env: { XDG_DATA_HOME: "C:\\elsewhere" } }))
      point.release()
      expect(await child.exited).toBe(3)
      expect(h.state().pending.phase).toBe("stopped-held")
      fs.writeFileSync(settingsFile(h), original)
      const prep = await h.run(["prepare", "dev", "--yes"])
      expect(prep.code, prep.out).toBe(1)
      expect(prep.out).toContain("resolved by running it again")
      expect(h.state().previous.commit).toBe(commits.A)
      ok(await h.run(["rollback", "--yes"]))
      expect(h.state().pending).toBeUndefined()
    },
    T,
  )
  test(
    "T-STALE-1 a registration rewritten while an old one is being removed is kept",
    async () => {
      const h = await installed("stale-race")
      ok(await h.run(["stop"]))
      fs.writeFileSync(regFile(h), JSON.stringify({ id: "old", version: "local", url: "http://127.0.0.1:9", pid: 4_000_000, password: "p" }))
      const point = pause(h, "stale-remove")
      const child = h.start(["stop"])
      await point.reached()
      const other = bystander()
      const replacement = JSON.stringify({ id: "new", version: "local", url: "http://127.0.0.1:9", pid: other.pid, password: "p" })
      fs.writeFileSync(regFile(h), replacement)
      point.release()
      expect(await child.exited).toBe(1)
      expect(fs.readFileSync(regFile(h), "utf8")).toBe(replacement)
      other.end()
      fs.rmSync(regFile(h))
    },
    T,
  )

  test(
    "T-HELPER-1 an OpenCode start command left running by a killed launcher: recovery holds until it ends, then recovers",
    async () => {
      const h = await prepared("helper")
      // The launcher is killed just before its start; a start command of the target's slot is still running (on
      // Linux a killed launcher's child survives; this starts one directly so the case holds on both platforms).
      const clear = exitAt(h, "switch-starting")
      expect((await h.run(["apply", "--yes"])).code).toBe(137)
      clear()
      const holdFile = path.join(h.home, "..", "start-hold")
      fs.writeFileSync(holdFile, "")
      h.setControl({ B: { startHold: holdFile } })
      const cli = path.join(h.home, "slots", "b", "packages", "cli")
      const helper = Bun.spawn({
        cmd: [process.execPath, "--cwd", cli, "--no-env-file", "--no-install", path.join(cli, "src", "index.ts"), "service", "start"],
        env: { ...h.env, XDG_STATE_HOME: path.join(h.home, "state"), XDG_CONFIG_HOME: path.join(h.home, "config"), XDG_DATA_HOME: path.join(h.home, "data"), OPENCODE_DB: path.join(h.home, "data", "acf.db") },
        stdout: "ignore",
        stderr: "ignore",
      })
      const until = Date.now() + 30_000
      while (!h.records_("service-start").some((item) => item.pid === helper.pid)) {
        if (Date.now() > until) throw new Error("the start command did not run")
        await Bun.sleep(100)
      }
      const held = await h.run(["apply", "--yes"])
      expect(held.code, held.out).toBe(3)
      expect(held.out).toContain("still running")
      expect(h.state().pending.phase).toBe("starting")
      // acf service stop refuses too while that command runs: it could start a service after the stop reports none.
      const stop = await h.run(["stop"])
      expect(stop.code, stop.out).toBe(1)
      expect(stop.out).toContain("not stopped")
      expect(stop.out).toContain("still running")
      fs.rmSync(holdFile)
      expect(await helper.exited).toBe(0)
      const recovered = await h.run(["apply", "--yes"])
      ok(recovered)
      expect(recovered.out).toContain("Recovered")
      expect(h.state().pending).toBeUndefined()
      expect(h.state().current.commit).toBe(commits.A)
      expect(registration(h)).toBeUndefined()
    },
    T,
  )
  test(
    "T-READY-4 a 200 that does not name the service's process is not readiness: nothing is committed",
    async () => {
      const h = await prepared("ready-nopid")
      // The start command's check and the launcher's identification get answers naming the process; later ones do not.
      h.setControl({ B: { serve: "nopid:2" } })
      const result = await h.run(["apply", "--yes"])
      expect([2, 3], result.out).toContain(result.code)
      expect(h.state().current.commit).toBe(commits.A)
      await h.stopAll()
    },
    T,
  )

  test(
    "T-START-4 a build that starts without applying the migrations it was expected to apply is not committed",
    async () => {
      const h = await installed("start-unmigrated")
      ok(await h.run(["prepare", "v1.1.0-acf.1"]))
      h.setControl({ C: { migrate: false } })
      const result = await h.run(["apply", "--migrate", "--yes"])
      expect(result.code, result.out).toBe(2)
      expect(result.out).toContain("does not carry exactly this build's migrations")
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.ledger()).toEqual(BASE)
    },
    T,
  )

  test(
    "T-INSTALL-6 an interrupted first install whose slot moved is not committed as it is; install prepares it again",
    async () => {
      const h = track(home("install-moved"))
      const clear = exitAt(h, "switch-ready")
      expect((await h.install(c, "v1.0.0-acf.1")).code).toBe(137)
      clear()
      const slotA = path.join(h.home, "slots", "a")
      git(slotA, "checkout", "--quiet", "--detach", commits.D)
      const again = await h.install(c, "v1.0.0-acf.1")
      ok(again)
      expect(again.out).toContain("Resuming")
      expect(git(slotA, "rev-parse", "HEAD")).toBe(commits.A)
      expect(h.state().current.commit).toBe(commits.A)
    },
    T,
  )

  test(
    "T-FIX-1 fix forward: after a migrating apply fails, a corrected build prepared while held is the one retried",
    async () => {
      const h = await installed("fix-forward")
      ok(await h.run(["prepare", "v1.1.0-acf.1"]))
      h.setControl({ C: { serve: "exit-after-migrate", startTimeout: 4000 } })
      const failed = await h.run(["apply", "--migrate", "--yes"])
      expect(failed.code, failed.out).toBe(3)
      expect(failed.out).toContain("fix forward")
      expect(h.ledger()).toEqual(MORE)
      // A build that does not know the migrations the database gained is refused at prepare; the held record keeps C.
      const other = await h.run(["prepare", "v1.0.0-acf.2", "--yes"])
      expect(other.code, other.out).toBe(1)
      expect(other.out).toContain("preparing a replacement in slot b")
      expect(h.state().next.commit).toBe(commits.C)
      const fixed = await h.run(["prepare", "v1.1.0-acf.2", "--yes"])
      expect(fixed.code, fixed.out).toBe(0)
      expect(fixed.out).toContain("it retries with this build")
      const retried = await h.run(["apply", "--yes"])
      ok(retried)
      expect(retried.out).toContain("v1.1.0-acf.2")
      expect(h.state().current.commit).toBe(commits.C2)
      expect(h.state().migrated).toEqual([expect.objectContaining({ by: commits.C2, from: commits.A, ids: ["20260201000000_three"] })])
      const back = await h.run(["rollback", "--yes"])
      expect(back.code).toBe(1)
      expect(back.out).toContain("in the update to v1.1.0-acf.2")
      expect(h.sentinel()).toEqual(["kept"])
    },
    T,
  )

  test(
    "T-SMOKE-2 a build whose own bootstrap disagrees with its migration files is refused at prepare",
    async () => {
      const h = await installed("smoke-ledger")
      const result = await h.run(["prepare", "hidden", "--yes"])
      expect(result.code, result.out).toBe(1)
      expect(result.out).toContain("test database's migrations differ")
      expect(h.state().next).toBeUndefined()
      expect(fs.readdirSync(path.join(h.home, "tmp")).length).toBeLessThanOrEqual(1)
    },
    T,
  )

  test(
    "T-ARGS-1 a flag's value cannot be the next flag; unknown flags refuse; acf-rollback takes --yes",
    async () => {
      const h = await prepared("args")
      const note = await h.run(["prepare", "dev", "--note", "--yes"])
      expect(note.code).toBe(1)
      expect(note.out).toContain("--note needs a value")
      const bogus = await h.run(["apply", "--bogus"])
      expect(bogus.code).toBe(1)
      expect(bogus.out).toContain("unknown option --bogus")
      expect(h.state().pending).toBeUndefined()
      ok(await h.run(["apply", "--yes"]))
      ok(await h.run(["rollback", "--yes"]))
      expect(h.state().current.commit).toBe(commits.A)
    },
    T,
  )
})

describe("second review fixes", () => {
  const until = async (check: () => boolean, label: string, limit = 30_000) => {
    const end = Date.now() + limit
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${label}`)
      await Bun.sleep(100)
    }
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  test(
    "T-FALLBACK-2 the build you had stops before its record clears: held with the record kept, then recovered",
    async () => {
      const h = await prepared("fallback-owner")
      h.setControl({ B: { serve: "fail", startTimeout: 4000 } })
      const point = pause(h, "fallback-ready")
      const child = h.start(["apply", "--yes"])
      await point.reached()
      const reg = registration(h)
      process.kill(reg.pid)
      await until(() => !alive(reg.pid), "the old service to end")
      point.release()
      const [stdout, stderr] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text()])
      const out = stdout + stderr
      expect(await child.exited, out).toBe(3)
      expect(out).toContain("the build you had was started")
      expect(h.state().pending.fallback).toBe(true)
      const recovered = await h.run(["apply", "--yes"])
      ok(recovered)
      expect(recovered.out).toContain("Recovered")
      expect(h.state().pending).toBeUndefined()
      expect(h.state().current.commit).toBe(commits.A)
    },
    T,
  )

  test(
    "T-READY-5 a service replaced before the last check: not committed, and the replacement is not stopped",
    async () => {
      const h = await prepared("owner-change")
      const point = pause(h, "switch-ready")
      const child = h.start(["apply", "--yes"])
      await point.reached()
      const first = registration(h)
      process.kill(first.pid)
      await until(() => !alive(first.pid), "the new service to end")
      expect(startSlotService(h, "b")).toBe(0)
      const second = registration(h)
      expect(second.pid).not.toBe(first.pid)
      const stops = h.records_("service-stop").length
      point.release()
      const [stdout, stderr] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text()])
      const out = stdout + stderr
      expect(await child.exited, out).toBe(3)
      expect(out).toContain("nothing was stopped")
      expect(h.records_("service-stop").length).toBe(stops)
      expect(alive(second.pid)).toBe(true)
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.state().pending).toBeDefined()
      process.kill(second.pid)
    },
    T,
  )

  test(
    "T-INSTALL-7 a first install interrupted once its database exists: the database missing afterwards is refused, not created again",
    async () => {
      const h = track(home("install-db"))
      const clear = exitAt(h, "switch-ready")
      expect((await h.install(c, "v1.0.0-acf.1")).code).toBe(137)
      clear()
      expect(h.state().fresh_db).toBe(false)
      ok(await h.run(["stop"]))
      const aside = path.join(h.home, "..", "db-aside")
      fs.mkdirSync(aside)
      for (const name of ["acf.db", "acf.db-wal", "acf.db-shm"]) {
        const file = path.join(h.home, "data", name)
        if (fs.existsSync(file)) fs.renameSync(file, path.join(aside, name))
      }
      const again = await h.install(c, "v1.0.0-acf.1")
      expect(again.code, again.out).toBe(1)
      expect(again.out).toContain("database missing")
      expect(fs.existsSync(db(h))).toBe(false)
    },
    T,
  )

  test(
    "T-UNKNOWN-1 a Bun process that cannot be read: apply refuses before anything stops",
    async () => {
      const h = await prepared("unknown")
      const p0 = registration(h).pid
      const stops = h.records_("service-stop").length
      const injected = path.join(h.hooks, "unknown-pids.json")
      fs.writeFileSync(injected, JSON.stringify([4_000_001]))
      const refused = await h.run(["apply", "--yes"])
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain("could not be read")
      expect(registration(h).pid).toBe(p0)
      expect(h.records_("service-stop").length).toBe(stops)
      expect(h.state().pending).toBeUndefined()
      fs.rmSync(injected)
      ok(await h.run(["apply", "--yes"]))
    },
    T,
  )

  test.skipIf(WIN)(
    "T-BUN-1 a configured Bun of another version than the build declares: apply refuses before anything stops",
    async () => {
      const h = await prepared("bun-other")
      const fake = path.join(h.home, "..", "fake-bun")
      fs.writeFileSync(fake, "#!/bin/sh\necho 9.9.9\n", { mode: 0o755 })
      const file = path.join(h.home, "launcher", "launcher.json")
      const original = fs.readFileSync(file, "utf8")
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original), bun: fake }))
      const p0 = registration(h).pid
      const stops = h.records_("service-stop").length
      try {
        const apply = await h.run(["apply", "--yes"])
        expect(apply.code, apply.out).toBe(1)
        expect(apply.out).toContain("9.9.9")
        expect(apply.out).toContain("run install again with it, from your clone:\n  bun --no-env-file --no-install acf/launcher/launcher.ts install v1.0.0-acf.1 --home ")
        expect(apply.out).not.toContain("acf-update install")
        expect(registration(h).pid).toBe(p0)
        expect(h.records_("service-stop").length).toBe(stops)
        expect(h.state().pending).toBeUndefined()
        const clients = h.records_("client").length
        const opened = await h.run(["run", "models"])
        expect(opened.code, opened.out).toBe(1)
        expect(opened.out).toContain("needs Bun")
        expect(opened.out).toContain("9.9.9")
        expect(h.records_("client").length).toBe(clients)
      } finally {
        fs.writeFileSync(file, original)
      }
    },
    T,
  )

  test(
    "T-SMOKE-3 a test start whose service does not name its own process: nothing is stopped and the test folder is kept",
    async () => {
      const h = await installed("smoke-owner")
      const refused = await h.run(["prepare", "smokebad", "--yes"])
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain("test folder kept")
      expect(h.records_("service-stop").filter((item) => item.name === "F").length).toBe(0)
      const kept = fs.readdirSync(path.join(h.home, "tmp")).filter((name) => name.startsWith("smoke-"))
      expect(kept.length).toBe(1)
      for (const item of h.records_("serve").filter((record) => record.name === "F")) if (alive(item.pid)) process.kill(item.pid)
    },
    T,
  )

  test(
    "T-FALLBACK-3 after a held fallback, another service of the old slot is neither adopted nor stopped; acf-update stop, then recovery",
    async () => {
      const h = await prepared("fallback-replaced")
      h.setControl({ B: { serve: "fail", startTimeout: 4000 } })
      const point = pause(h, "fallback-ready")
      const child = h.start(["apply", "--yes"])
      await point.reached()
      const owner = registration(h)
      process.kill(owner.pid)
      await until(() => !alive(owner.pid), "the old service to end")
      point.release()
      expect(await child.exited).toBe(3)
      expect(h.state().pending.owner.pid).toBe(owner.pid)
      expect(startSlotService(h, "a")).toBe(0)
      const replacement = registration(h)
      const stops = h.records_("service-stop").length
      const held = await h.run(["apply", "--yes"])
      expect(held.code, held.out).toBe(3)
      expect(held.out).toContain("cannot confirm")
      expect(h.records_("service-stop").length).toBe(stops)
      expect(alive(replacement.pid)).toBe(true)
      expect(h.state().pending).toBeDefined()
      ok(await h.run(["stop"]))
      const recovered = await h.run(["apply", "--yes"])
      ok(recovered)
      expect(recovered.out).toContain("Recovered")
      expect(h.state().pending).toBeUndefined()
    },
    T,
  )

  test(
    "T-INSTALL-8 a first install interrupted after its start was recorded: no database is created again without --fresh",
    async () => {
      const h = track(home("install-dispatched"))
      const clear = exitAt(h, "switch-starting")
      expect((await h.install(c, "v1.0.0-acf.1")).code).toBe(137)
      clear()
      expect(h.state().pending.phase).toBe("starting")
      expect(fs.existsSync(db(h))).toBe(false)
      const refused = await h.install(c, "v1.0.0-acf.1")
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain("may have created a database")
      expect(fs.existsSync(db(h))).toBe(false)
      expect(h.state().pending).toBeDefined()
      const fresh = await h.install(c, "v1.0.0-acf.1", ["--fresh"])
      ok(fresh)
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.ledger()).toEqual(BASE)
    },
    T,
  )

  test(
    "T-INSTALL-9 the same interrupted install --fresh run again with its database present resumes on that database",
    async () => {
      const h = track(home("install-fresh-again"))
      const clear = exitAt(h, "switch-ready")
      expect((await h.install(c, "v1.0.0-acf.1", ["--fresh"])).code).toBe(137)
      clear()
      ok(await h.run(["stop"]))
      expect(fs.existsSync(db(h))).toBe(true)
      const again = await h.install(c, "v1.0.0-acf.1", ["--fresh"])
      ok(again)
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.sentinel()).toEqual(["kept"])
    },
    T,
  )

  test(
    "T-INSTALL-10 a resumed install --fresh refused by a settings check keeps its record; after the repair the same command resumes",
    async () => {
      const h = track(home("install-repair"))
      const clear = exitAt(h, "switch-ready")
      expect((await h.install(c, "v1.0.0-acf.1", ["--fresh"])).code).toBe(137)
      clear()
      ok(await h.run(["stop"]))
      const original = fs.readFileSync(settingsFile(h), "utf8")
      fs.writeFileSync(settingsFile(h), JSON.stringify({ ...JSON.parse(original), env: { XDG_DATA_HOME: path.join(h.home, "..", "elsewhere") } }))
      const refused = await h.install(c, "v1.0.0-acf.1", ["--fresh"])
      expect(refused.code, refused.out).toBe(1)
      expect(h.state().pending.operation).toBe("install")
      fs.writeFileSync(settingsFile(h), original)
      const again = await h.install(c, "v1.0.0-acf.1", ["--fresh"])
      ok(again)
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.sentinel()).toEqual(["kept"])
    },
    T,
  )

  test(
    "T-STOP-6 acf-update stop does not report 'not running' while an OpenCode restart is between its stop and its start",
    async () => {
      const h = await installed("stop-restart")
      const mid = path.join(h.home, "..", "restart-mid")
      fs.writeFileSync(mid, "")
      h.setControl({ "*": { restartMidHold: mid } })
      const restart = h.start(["run", "service", "restart"])
      await until(() => h.records_("service-restart").length === 1 && registration(h) === undefined, "the restart's stop")
      const held = await h.run(["stop"])
      expect(held.code, held.out).toBe(3)
      expect(held.out).toContain("not confirmed")
      fs.rmSync(mid)
      expect(await restart.exited).toBe(0)
      expect(registration(h)).toBeDefined()
      const stopped = await h.run(["stop"])
      ok(stopped)
      expect(stopped.out).toContain("is stopped")
      expect(registration(h)).toBeUndefined()
    },
    T,
  )

  test(
    "T-STOP-7 acf-update stop does not report 'not running' when a service registers while it checks",
    async () => {
      const h = await installed("stop-appeared")
      ok(await h.run(["stop"]))
      expect(registration(h)).toBeUndefined()
      const gate = pause(h, "stop-checked")
      const pending = h.run(["stop"])
      await gate.reached()
      expect(startSlotService(h, "a")).toBe(0)
      expect(registration(h)).toBeDefined()
      gate.release()
      const held = await pending
      expect(held.code, held.out).toBe(3)
      expect(held.out).toContain("appeared while checking")
      ok(await h.run(["stop"]))
      expect(registration(h)).toBeUndefined()
    },
    T,
  )

  test(
    "T-STOP-8 acf-update stop when the launcher's Bun cannot be started: exit 3, the stop not issued, the service still running",
    async () => {
      const h = await installed("stop-no-bun")
      const pid = registration(h)?.pid
      expect(pid).toBeDefined()
      const file = path.join(h.home, "launcher", "launcher.json")
      const saved = fs.readFileSync(file, "utf8")
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), bun: path.join(h.home, WIN ? "no-such-bun.exe" : "no-such-bun") }))
      try {
        const held = await h.run(["stop"])
        expect(held.code, held.out).toBe(3)
        expect(held.out).toContain("could not issue or confirm the stop")
        expect(held.out).not.toContain("the stop was issued")
        expect(registration(h)?.pid).toBe(pid)
      } finally {
        fs.writeFileSync(file, saved)
      }
      ok(await h.run(["stop"]))
      expect(registration(h)).toBeUndefined()
    },
    T,
  )
})

describe("slot ownership", () => {
  test(
    "T-SLOT-2 a slot whose worktree links Git wrote relative is the launcher's; one whose links name another place is not",
    async () => {
      const { internal } = await import(SOURCE)
      const base = dir("relative-links")
      const repo = path.join(base, "repo")
      fs.mkdirSync(repo)
      git(repo, "init", "--quiet", "-b", "main")
      git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "one")
      // The slot sits one level deeper below the base than the worktree folder does, so the two bases differ.
      const L = internal.layout(path.join(base, "deeper", "still", "home"))
      const slot = path.join(L.slots, "a")
      fs.mkdirSync(L.slots, { recursive: true })
      git(repo, "worktree", "add", "--quiet", "--detach", slot, "HEAD")
      const state = { schema: 1, fresh_db: true, migrated: [], slots: { a: "ready" } }
      expect(internal.ownSlot(L, repo, "a", state)).toBe(true)
      // As Git writes them with worktree.useRelativePaths: the slot's .git relative to the slot, the worktree folder's
      // gitdir relative to that folder.
      const dotgit = path.join(slot, ".git")
      const admin = path.resolve(slot, /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotgit, "utf8"))![1])
      fs.writeFileSync(dotgit, `gitdir: ${path.relative(slot, admin).replace(/\\/g, "/")}\n`)
      fs.writeFileSync(path.join(admin, "gitdir"), `${path.relative(admin, dotgit).replace(/\\/g, "/")}\n`)
      expect(internal.ownSlot(L, repo, "a", state)).toBe(true)
      // Without this home's record, or with the worktree folder's gitdir naming another place, it is not.
      expect(internal.ownSlot(L, repo, "a", { ...state, slots: {} })).toBe(false)
      fs.writeFileSync(path.join(admin, "gitdir"), `${path.join(base, "elsewhere", ".git").replace(/\\/g, "/")}\n`)
      expect(internal.ownSlot(L, repo, "a", state)).toBe(false)
    },
    T,
  )
})

describe("printed commands", () => {
  test(
    "T-HINT-1 the install command a message prints reads back, in the shell it names, as the same arguments",
    async () => {
      const { internal } = await import(SOURCE)
      const base = dir("hint")
      const printer = path.join(base, "argv.ts")
      fs.writeFileSync(printer, "console.log(JSON.stringify(process.argv.slice(2)))\n")
      const cases = WIN
        ? [
            ["v1.0.0-acf.1", path.join(base, "home with space")],
            ["@trial", path.join(base, "plain-home")],
            ["feat/a+b", path.join(base, "cost$5 home")],
            ["<release>", path.join(base, "home with space")],
          ]
        : [
            ["v1.0.0-acf.1", path.join(base, "home with space")],
            ["@trial", path.join(base, "it's $HOME äö")],
            ["feat/a+b", path.join(base, "plain-home")],
            ["<release>", path.join(base, "plain-home")],
          ]
      const prefix = "bun --no-env-file --no-install acf/launcher/launcher.ts install "
      // With no release known, the placeholder and the note to replace it; a release named like it is not the placeholder.
      const template: string = internal.installAgain(internal.layout(path.join(base, "plain-home")))
      expect(template).toContain(`${prefix}<release> --home`)
      expect(template).toContain("(replace <release> with the release to install)")
      expect(internal.installAgain(internal.layout(path.join(base, "plain-home")), "<release>")).not.toContain("(replace <release>")
      let n = 0
      for (const [ref, folder] of cases) {
        const text: string = internal.installAgain(internal.layout(folder), ref)
        const lines = text.split("\n").map((line) => line.trim()).filter(Boolean)
        const command = lines.find((line) => line.startsWith(prefix))
        expect(command, text).toBeDefined()
        const rest = command!.slice(prefix.length)
        const powershell = lines.includes("(in PowerShell)")
        expect(powershell, text).toBe(WIN && folder.includes("$"))
        const shells = !WIN ? ["bash"] : powershell ? ["powershell"] : ["cmd", "powershell"]
        for (const shell of shells) {
          const script = path.join(base, `run-${++n}.${shell === "bash" ? "sh" : shell === "cmd" ? "cmd" : "ps1"}`)
          if (shell === "bash") fs.writeFileSync(script, `'${process.execPath}' '${printer}' ${rest}\n`)
          if (shell === "cmd") fs.writeFileSync(script, `@echo off\r\n"${process.execPath}" "${printer}" ${rest}\r\n`)
          if (shell === "powershell") fs.writeFileSync(script, `& '${process.execPath}' '${printer}' ${rest}\r\n`)
          const cmd =
            shell === "bash"
              ? ["bash", script]
              : shell === "cmd"
                ? ["cmd.exe", "/d", "/c", script]
                : ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script]
          const result = Bun.spawnSync({ cmd, stdout: "pipe", stderr: "pipe" })
          const out = result.stdout.toString().trim()
          expect(out, `${shell}: ${command}\n${result.stderr.toString()}`).toBe(JSON.stringify([ref, "--home", folder]))
        }
      }
    },
    T,
  )

  test(
    "T-HINT-2 a first install whose start failed: status prints the reason on its own line and the command once, after it",
    async () => {
      const h = track(home("install-start-failed"))
      h.setControl({ A: { serve: "fail", startTimeout: 4000 } })
      const failed = await h.install(c, "v1.0.0-acf.1")
      expect(failed.code, failed.out).toBe(3)
      expect(failed.out).toContain("install did not complete")
      expect(failed.out).toContain("run install again from your clone:")
      const report = await h.run(["status"])
      ok(report)
      expect(report.out).toMatch(/^  Why: ACF is stopped; install did not complete/m)
      const commands = report.out.split(/\r?\n/).filter((line) => line.includes("acf/launcher/launcher.ts install"))
      expect(commands.length, report.out).toBe(1)
      expect(commands[0].trimEnd(), report.out).toMatch(/ install v1\.0\.0-acf\.1 --home .*[^.)]$/)
    },
    T,
  )
})

describe("bundled skills", () => {
  const skillsOf = (h: Home, slot: string) => path.join(h.home, "slots", slot, "acf", "skills")
  const content = (item: { env: Record<string, string> }) =>
    item.env.OPENCODE_CONFIG_CONTENT === undefined ? undefined : JSON.parse(item.env.OPENCODE_CONFIG_CONTENT)
  const live = (h: Home, name: string) => serves(h, name).filter((item) => !item.env.OPENCODE_TEST_HOME).at(-1)
  const smokeOf = (h: Home, name: string) => serves(h, name).filter((item) => item.env.OPENCODE_TEST_HOME?.includes("smoke-")).at(-1)
  const client = (h: Home) => h.records_("client").at(-1)
  const userFiles = (h: Home) =>
    ["opencode.json", "opencode.jsonc", "isc.jsonc"]
      .map((name) => path.join(h.home, "config", "opencode", name))
      .filter((file) => fs.existsSync(file))
      .map((file) => [path.basename(file), fs.readFileSync(file, "utf8")])

  test(
    "T-REG-1 each process that runs a build gets that build's skills: install, its test start, acf, prepare, apply and rollback",
    async () => {
      const h = track(home("skills"))
      ok(await h.install(c, "v1.0.0-acf.3"))
      expect(content(live(h, "G")).skills).toEqual([skillsOf(h, "a")])
      expect(content(smokeOf(h, "G")).skills).toEqual([skillsOf(h, "a")])
      ok(await h.run(["run", "models"]))
      expect(content(client(h)).skills).toEqual([skillsOf(h, "a")])
      ok(await h.run(["prepare", "v1.0.0-acf.4"]))
      expect(content(smokeOf(h, "H")).skills).toEqual([skillsOf(h, "b")])
      ok(await h.run(["apply", "--yes"]))
      expect(content(live(h, "H")).skills).toEqual([skillsOf(h, "b")])
      ok(await h.run(["run", "models"]))
      expect(content(client(h)).skills).toEqual([skillsOf(h, "b")])
      ok(await h.run(["rollback", "--yes"]))
      expect(serves(h).filter((item) => !item.env.OPENCODE_TEST_HOME).at(-1).name).toBe("G")
      expect(content(live(h, "G")).skills).toEqual([skillsOf(h, "a")])
      const status = await h.run(["status"])
      expect(status.out).toContain(`Skills: ${skillsOf(h, "a")}`)
      // A build without acf/skills gets no document at all.
      ok(await h.run(["prepare", "v1.0.0-acf.2", "--yes"]))
      ok(await h.run(["apply", "--yes"]))
      expect(content(live(h, "B"))).toBeUndefined()
      expect((await h.run(["status"])).out).toContain("bundles none")
    },
    T,
  )

  test(
    "T-REG-2 the user's config files are never written: an existing home's files stay byte-identical, a fresh home gets none",
    async () => {
      const fresh = track(home("skills-fresh"))
      ok(await fresh.install(c, "v1.0.0-acf.3"))
      expect(userFiles(fresh)).toEqual([])
      const h = track(home("skills-existing"))
      ok(await h.install(c, "v1.0.0-acf.3"))
      const folder = path.join(h.home, "config", "opencode")
      fs.writeFileSync(path.join(folder, "opencode.jsonc"), `// mine\n{\n  "skills": ["${path.join(h.home, "..", "mine").replace(/\\/g, "\\\\")}"],\n}\n`)
      fs.writeFileSync(path.join(folder, "isc.jsonc"), `{ "console": { } }\n`)
      const before = userFiles(h)
      ok(await h.run(["run", "models"]))
      ok(await h.run(["prepare", "v1.0.0-acf.4"]))
      ok(await h.run(["apply", "--yes"]))
      ok(await h.run(["rollback", "--yes"]))
      ok(await h.run(["stop"]))
      ok(await h.run(["status"]))
      expect(userFiles(h)).toEqual(before)
      // A home set up by the manual guide lists the clone's copy: status notes it.
      fs.writeFileSync(path.join(folder, "opencode.json"), JSON.stringify({ skills: [path.join(c.root, "acf", "skills")] }))
      expect((await h.run(["status"])).out).toContain("mentions")
    },
    T,
  )

  test(
    "T-REG-3 saved service settings that set OPENCODE_CONFIG_CONTENT refuse before anything stops",
    async () => {
      const h = await installed("skills-saved", "v1.0.0-acf.3")
      const before = registration(h)
      const original = fs.readFileSync(settingsFile(h), "utf8")
      fs.writeFileSync(settingsFile(h), JSON.stringify({ ...JSON.parse(original), env: { OPENCODE_CONFIG_CONTENT: "{}" } }))
      const stops = h.records_("service-stop").length
      const refused = await h.run(["run", "models"])
      expect(refused.code).toBe(1)
      expect(refused.out).toContain("OPENCODE_CONFIG_CONTENT")
      expect(h.records_("service-stop").length).toBe(stops)
      expect(registration(h).pid).toBe(before.pid)
      fs.writeFileSync(settingsFile(h), original)
    },
    T,
  )

  test(
    "T-REG-5 a document the user passes in OPENCODE_CONFIG_CONTENT is kept with the skills entry added; one that is not an object refuses before anything changes",
    async () => {
      const mine = path.join(c.root, "..", "user-skills")
      const h = await installed("skills-user", "v1.0.0-acf.3", { OPENCODE_CONFIG_CONTENT: JSON.stringify({ username: "me", skills: [mine] }) })
      const doc = content(live(h, "G"))
      expect(doc.username).toBe("me")
      expect(doc.skills).toEqual([mine, skillsOf(h, "a")])
      ok(await h.run(["prepare", "v1.0.0-acf.4"]))
      // The test start keeps to the launcher's own document.
      expect(content(smokeOf(h, "H"))).toEqual({ skills: [skillsOf(h, "b")] })
      const pid = registration(h).pid
      for (const bad of ["not json", "[1]", JSON.stringify({ skills: "x" })]) {
        const refusedApply = await h.run(["apply", "--yes"], { env: { OPENCODE_CONFIG_CONTENT: bad } })
        expect(refusedApply.code, refusedApply.out).toBe(1)
        expect(refusedApply.out).toContain("OPENCODE_CONFIG_CONTENT in your environment")
        expect((await h.run(["run", "models"], { env: { OPENCODE_CONFIG_CONTENT: bad } })).code).toBe(1)
      }
      expect(registration(h).pid).toBe(pid)
      expect(h.state().pending).toBeUndefined()
      expect(h.state().current.commit).toBe(commits.G)
    },
    T,
  )

  test(
    "T-REG-6 the skills path is JSON-encoded: a home whose path has spaces" + (WIN ? "" : " and non-ASCII letters"),
    async () => {
      const h = track(home(WIN ? "skills with spaces" : "skills with spaces äö"))
      ok(await h.install(c, "v1.0.0-acf.3"))
      const doc = content(live(h, "G"))
      expect(doc.skills).toEqual([skillsOf(h, "a")])
      expect(fs.existsSync(path.join(doc.skills[0], "sub-instance-interlink", "SKILL.md"))).toBe(true)
    },
    T,
  )
  test(
    "T-REG-7 the launcher's own stops carry no skills document, the test start's stop included, with a document of the user's set",
    async () => {
      const mine = path.join(c.root, "..", "user-skills")
      const h = await installed("skills-stops", "v1.0.0-acf.3", { OPENCODE_CONFIG_CONTENT: JSON.stringify({ username: "me", skills: [mine] }) })
      ok(await h.run(["prepare", "v1.0.0-acf.4"]))
      ok(await h.run(["apply", "--yes"]))
      ok(await h.run(["stop"]))
      const stops = h.records_("service-stop")
      expect(stops.filter((item) => item.env.OPENCODE_TEST_HOME?.includes("smoke-")).length).toBeGreaterThanOrEqual(2)
      expect(stops.filter((item) => !item.env.OPENCODE_TEST_HOME).length).toBeGreaterThanOrEqual(2)
      for (const item of stops) expect(item.env.OPENCODE_CONFIG_CONTENT, JSON.stringify(item.argv)).toBeUndefined()
      // The test start itself had its document.
      expect(content(smokeOf(h, "H"))).toEqual({ skills: [skillsOf(h, "b")] })
    },
    T,
  )

  test(
    "T-REG-8 a user's document survives a failed switch: the target start carries the target slot's entry, the fallback start the old slot's",
    async () => {
      const mine = path.join(c.root, "..", "user-skills")
      const user = { username: "me", skills: [mine] }
      const h = await installed("skills-fallback", "v1.0.0-acf.3", { OPENCODE_CONFIG_CONTENT: JSON.stringify(user) })
      ok(await h.run(["prepare", "v1.0.0-acf.4"]))
      const before = serves(h, "G").filter((item) => !item.env.OPENCODE_TEST_HOME).length
      h.setControl({ H: { serve: "fail", startTimeout: 4000 } })
      const failed = await h.run(["apply", "--yes"])
      expect(failed.code, failed.out).toBe(2)
      expect(content(live(h, "H"))).toEqual({ ...user, skills: [mine, skillsOf(h, "b")] })
      expect(serves(h, "G").filter((item) => !item.env.OPENCODE_TEST_HOME).length).toBe(before + 1)
      expect(content(live(h, "G"))).toEqual({ ...user, skills: [mine, skillsOf(h, "a")] })
      expect(h.state().current.commit).toBe(commits.G)
    },
    T,
  )

  test(
    "T-REG-9 saved service settings that set the variable refuse a prepared apply before anything stops" + (WIN ? ", the name matched in any case" : ""),
    async () => {
      const h = await installed("skills-saved-apply", "v1.0.0-acf.3")
      ok(await h.run(["prepare", "v1.0.0-acf.4"]))
      const before = registration(h)
      const original = fs.readFileSync(settingsFile(h), "utf8")
      const name = WIN ? "opencode_Config_Content" : "OPENCODE_CONFIG_CONTENT"
      fs.writeFileSync(settingsFile(h), JSON.stringify({ ...JSON.parse(original), env: { [name]: "{}" } }))
      const stops = h.records_("service-stop").length
      const refused = await h.run(["apply", "--yes"])
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain(name)
      expect(h.records_("service-stop").length).toBe(stops)
      expect(registration(h).pid).toBe(before.pid)
      expect(h.state().pending).toBeUndefined()
      expect(h.state().current.commit).toBe(commits.G)
      fs.writeFileSync(settingsFile(h), original)
      ok(await h.run(["apply", "--yes"]))
    },
    T,
  )

  test(
    "T-REG-10 a document with OpenCode's {env:...} or {file:...} references, written or produced by decoding, refuses before anything changes; with nothing to add, an accepted document passes unchanged",
    async () => {
      const h = await installed("skills-references", "v1.0.0-acf.3")
      ok(await h.run(["prepare", "v1.0.0-acf.4"]))
      const pid = registration(h).pid
      // A brace written as \u007b keeps the text literal for OpenCode, but the rewrite would make it a reference.
      const escaped = '{"username":"\\u007benv:HOME}"}'
      const intended = '{"username":"{env:ACF_TEST_NAME}","skills":[]}'
      const file = '{"instructions":["{file:notes.md}"]}'
      // JSON.parse keeps the last of two equal keys; the dropped one still reaches OpenCode's substitution as written.
      const duplicate = '{"username":"{env:ACF_TEST_NAME}","username":"me"}'
      for (const doc of [escaped, intended, file, duplicate])
        for (const verb of [["apply", "--yes"], ["run", "models"]]) {
          const refused = await h.run(verb, { env: { OPENCODE_CONFIG_CONTENT: doc } })
          expect(refused.code, refused.out).toBe(1)
          expect(refused.out).toContain("{env:...} or {file:...} references")
        }
      expect(registration(h).pid).toBe(pid)
      expect(h.state().current.commit).toBe(commits.G)
      // A build without bundled skills: the document passes on exactly as written.
      const spaced = '{ "username" : "me" }'
      ok(await h.run(["prepare", "v1.0.0-acf.2", "--yes"]))
      ok(await h.run(["apply", "--yes"], { env: { OPENCODE_CONFIG_CONTENT: spaced } }))
      expect(live(h, "B").env.OPENCODE_CONFIG_CONTENT).toBe(spaced)
    },
    T,
  )

  test.skipIf(WIN)(
    "T-REG-11 a home whose path OpenCode would read as a reference is refused at install, before anything is written",
    async () => {
      const h = track(home("skills {env:HOME} ref"))
      const refused = await h.install(c, "v1.0.0-acf.3")
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain("{env:...} or {file:...} reference")
      expect(fs.existsSync(h.home)).toBe(false)
    },
    T,
  )
})

describe("the caller's working folder", () => {
  const real = (folder: string) => fs.realpathSync.native(folder)
  const caller = (h: Home) => {
    const folder = path.join(h.home, "..", "project")
    fs.mkdirSync(folder, { recursive: true })
    // A project's own bunfig.toml, which no process of the build may read.
    fs.writeFileSync(path.join(folder, "bunfig.toml"), 'preload = ["./not-the-launcher-preload.ts"]\n')
    return folder
  }
  const pinned = (h: Home) => `--config=${path.join(h.home, "launcher", "bunfig.toml")}`

  test(
    "T-CWD-1 acf runs OpenCode in the caller's folder with bunfig pinned; a service the client starts gets the pin",
    async () => {
      const h = await installed("cwd")
      const folder = caller(h)
      ok(await h.run(["stop"]))
      h.setControl({ A: { clientEnsure: true } })
      ok(await h.run(["run", "models"], { env: { ACF_CALLER_CWD: folder } }))
      const client = h.records_("client").at(-1)
      expect(real(client.cwd)).toBe(real(folder))
      expect(client.args).toEqual(["models"])
      expect(client.execArgv).toContain(pinned(h))
      expect(client.execArgv).not.toContain("--cwd")
      // The client started the service, from a folder whose bunfig.toml would fail it: OpenCode forwards the pinned one.
      // (OpenCode's own service changes to the user's home folder at boot; the fixture's stays where it started.)
      const service = serves(h, "A").at(-1)
      expect(service.pid).toBe(registration(h)?.pid)
      expect(service.execArgv).toContain(pinned(h))
      h.setControl({})
      ok(await h.run(["stop"]))
      expect(registration(h)).toBeUndefined()
      // No argument: OpenCode gets none and runs in the caller's folder, which the TUI takes for the project.
      ok(await h.run(["run"], { env: { ACF_CALLER_CWD: folder } }))
      expect(h.records_("client").at(-1).args).toEqual([])
      expect(real(h.records_("client").at(-1).cwd)).toBe(real(folder))
    },
    T,
  )

  test(
    "T-CWD-2 the CLI's preloads are named by path, for acf and its test start, and reach a service the client starts",
    async () => {
      const h = track(home("cwd-preload"))
      ok(await h.install(c, "preload"))
      const preload = real(path.join(h.home, "slots", "a", "packages", "cli", "fixture-preload.ts"))
      // The test start ran from a folder with a failing bunfig.toml of its own, and passed.
      const smoke = serves(h, "P").find((item) => item.env.OPENCODE_TEST_HOME?.includes("smoke-"))
      expect(smoke.preloaded).toBe(true)
      expect(smoke.execArgv).toContain(pinned(h))
      const folder = caller(h)
      ok(await h.run(["stop"]))
      h.setControl({ P: { clientEnsure: true } })
      ok(await h.run(["run", "models"], { env: { ACF_CALLER_CWD: folder } }))
      const client = h.records_("client").at(-1)
      expect(client.preloaded).toBe(true)
      const index = client.execArgv.indexOf("--preload")
      expect(index).toBeGreaterThan(-1)
      expect(real(client.execArgv[index + 1])).toBe(preload)
      const service = serves(h, "P").at(-1)
      expect(service.pid).toBe(registration(h)?.pid)
      expect(service.preloaded).toBe(true)
      h.setControl({})
    },
    T,
  )

  test(
    "T-CWD-3 a bunfig setting the launcher cannot carry refuses by name, at prepare and at acf; a missing preload refuses",
    async () => {
      const h = track(home("cwd-refuse"))
      ok(await h.install(c, "preload"))
      const smokes = () => (fs.existsSync(path.join(h.home, "tmp")) ? fs.readdirSync(path.join(h.home, "tmp")).filter((name) => name.startsWith("smoke-")) : [])
      const refused = await h.run(["prepare", "badbunfig"])
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain("sets smol")
      expect(h.state().next).toBeUndefined()
      // Refused before any test folder exists.
      expect(smokes()).toEqual([])
      const file = path.join(h.home, "slots", "a", "packages", "cli", "bunfig.toml")
      const original = fs.readFileSync(file, "utf8")
      const clients = () => h.records_("client").length
      const before = clients()
      fs.writeFileSync(file, 'logLevel = "debug"\n' + original)
      const named = await h.run(["run", "models"])
      expect(named.code, named.out).toBe(1)
      expect(named.out).toContain("sets logLevel")
      fs.writeFileSync(file, 'preload = ["./missing-preload.ts"]\n')
      const missing = await h.run(["run", "models"])
      expect(missing.code, missing.out).toBe(1)
      expect(missing.out).toContain("missing-preload.ts")
      expect(clients()).toBe(before)
      fs.writeFileSync(file, original)
      ok(await h.run(["run", "models"]))
      expect(clients()).toBe(before + 1)
    },
    T,
  )
})
describe("settings and tools the launcher cannot manage", () => {
  test.skipIf(WIN)(
    "T-LSOF-1 on Linux without lsof, install refuses before writing anything; with lsof on the same PATH it installs",
    async () => {
      const bin = dir("path-without-lsof")
      fs.symlinkSync(Bun.which("git")!, path.join(bin, "git"))
      const h = track(home("no-lsof", { PATH: bin }))
      const refused = await h.install(c, "v1.0.0-acf.1")
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain("lsof was not found on PATH")
      expect(fs.existsSync(h.home)).toBe(false)
      fs.symlinkSync(Bun.which("lsof")!, path.join(bin, "lsof"))
      ok(await h.install(c, "v1.0.0-acf.1"))
    },
    T,
  )

  test(
    "T-HOST-1 a saved hostname off this computer refuses install before writing and apply before stopping; localhost does not",
    async () => {
      const h = track(home("hostname"))
      fs.mkdirSync(path.dirname(settingsFile(h)), { recursive: true })
      fs.writeFileSync(settingsFile(h), JSON.stringify({ hostname: "0.0.0.0" }))
      const refused = await h.install(c, "v1.0.0-acf.1")
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain('set hostname "0.0.0.0"')
      expect(fs.existsSync(path.join(h.home, "launcher"))).toBe(false)
      expect(fs.existsSync(path.join(h.home, "slots"))).toBe(false)
      fs.writeFileSync(settingsFile(h), JSON.stringify({ hostname: "localhost" }))
      const installed = await h.install(c, "v1.0.0-acf.1")
      ok(installed)
      // The PATH advice names a line for the terminal in use, ahead of the one for new terminals.
      expect(installed.out).toContain("In this terminal, now:")
      ok(await h.run(["prepare", "v1.0.0-acf.2"]))
      const pid = registration(h)?.pid
      const saved = JSON.parse(fs.readFileSync(settingsFile(h), "utf8"))
      fs.writeFileSync(settingsFile(h), JSON.stringify({ ...saved, hostname: "192.0.2.1" }))
      const held = await h.run(["apply", "--yes"])
      expect(held.code, held.out).toBe(1)
      expect(held.out).toContain('set hostname "192.0.2.1"')
      expect(registration(h)?.pid).toBe(pid)
      expect(h.state().current.commit).toBe(commits.A)
      expect(h.state().pending).toBeUndefined()
      fs.writeFileSync(settingsFile(h), JSON.stringify({ ...saved, hostname: "127.0.0.1" }))
      ok(await h.run(["apply", "--yes"]))
      expect(h.state().current.commit).toBe(commits.B)
    },
    T,
  )

  test(
    "T-UPGRADE-1 acf upgrade and acf update refuse before OpenCode runs, also after an option's value; an option value that only looks like the command, and other commands, still run",
    async () => {
      const h = await installed("upgrade")
      const before = h.records_().length
      for (const args of [
        ["upgrade"],
        ["upgrade", "1.2.3"],
        ["--print-logs", "upgrade"],
        ["update"],
        ["--server", "http://127.0.0.1:1", "upgrade"],
        ["-s", "ses_fixture", "update"],
      ]) {
        const refused = await h.run(["run", ...args])
        expect(refused.code, refused.out).toBe(1)
        expect(refused.out).toContain("acf-update prepare")
        expect(refused.out).toContain(`acf ${args.at(-1) === "1.2.3" ? "upgrade" : args.at(-1)} is OpenCode's own upgrade command`)
      }
      expect(h.records_().length).toBe(before)
      // --prompt takes the next argument as its value, so this is no upgrade: it reaches OpenCode unchanged.
      ok(await h.run(["run", "--prompt", "upgrade"]))
      expect(h.records_("client").at(-1)?.args).toEqual(["--prompt", "upgrade"])
      ok(await h.run(["run", "--help"]))
    },
    T,
  )

  test(
    "T-SMOKE-STOP-1 when a test start's own stop fails, prepare reports what that stop said",
    async () => {
      const h = await installed("smoke-stop")
      const refused = await h.run(["prepare", "stopfail"])
      expect(refused.code, refused.out).toBe(1)
      expect(refused.out).toContain("test processes did not exit")
      expect(refused.out).toContain("OpenCode's service stop failed: fixture: could not confirm which process listens")
      // The kept test folder's service was started by this test: end it here.
      const tmp = path.join(h.home, "tmp")
      for (const name of fs.readdirSync(tmp)) {
        const file = path.join(tmp, name, "state", "opencode", "service-local.json")
        if (!fs.existsSync(file)) continue
        try {
          process.kill(JSON.parse(fs.readFileSync(file, "utf8")).pid)
        } catch {}
      }
    },
    T,
  )
})
