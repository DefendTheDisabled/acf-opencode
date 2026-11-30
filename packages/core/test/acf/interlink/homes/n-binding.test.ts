// CP-ocp-115: the N helpers' and startup escape's explicit operands are bound to this controller's own fixture homes,
// vault and channel before anything spawns (Homes.bindOperands), and the fixture child independently checks that a helper
// target or alias is a home this run's controller created. Synthetic stopped homes in a temporary root; no process runs.
import { expect, test } from "bun:test"
import { cp, mkdir, mkdtemp, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createdFixtureHome } from "../../../../../cli/script/interlink-homes-fixture-home"
import { controlled, escapeOperands, helperLaunch, helperOperands } from "./control"
import { cliArgv, helperArgs, type Home, Homes, type Operands } from "./home"
import { canonical, homeRoots, type Run } from "./manifest"

const grant = `grt_${"A".repeat(22)}`
const windows = process.platform === "win32"

async function fixture() {
  const parent = await canonical(await mkdtemp(path.join(os.tmpdir(), "cp115-bind-")), "folder")
  const root = path.join(parent, "FixtureRun")
  await mkdir(path.join(root, "private"), { recursive: true })
  const run = {
    root, build: path.join(parent, "FixtureBuild"), bun: process.execPath,
    privateDir: path.join(root, "private"),
    vault: path.join(root, "Vault"),
    channel: "local",
    id: "FixtureRunID",
    path: [path.dirname(process.execPath)],
    systemRoot: windows ? process.env.SystemRoot : undefined,
    ports: { a: 17221, b: 17222, model: 17223 },
  } as unknown as Run
  const homes = new Homes(run)
  const a = await homes.create("FixtureA", 17221, {})
  const b = await homes.create("FixtureB", 17222, {})
  // Each database exists, as it does after the provision's first start.
  for (const home of [a, b]) await writeFile(home.roots.database, "")
  return { parent, run, homes, a, b }
}

type Fixture = Awaited<ReturnType<typeof fixture>>
async function using(use: (made: Fixture) => Promise<void>) {
  const value = await fixture()
  try {
    await use(value)
  } finally {
    await rm(value.parent, { recursive: true, force: true })
  }
}

const outcome = (homes: Homes, operands: Operands) =>
  homes.bindOperands(operands).then((home: Home) => home.name, (error: Error) => error.message)

/** A link to a folder: a junction on Windows, a directory symlink on Linux. */
const linkTo = (target: string, at: string) => symlink(target, at, windows ? "junction" : "dir")
const unlinkFolder = (at: string) => (windows ? rmdir(at) : unlink(at))

test("a helper's own, or another created home's, exact operands bind; each allowance is typed and must be needed", async () => {
  await using(async ({ run, homes, a, b }) => {
    expect(await outcome(homes, helperOperands(run, a, "renew"))).toBe("FixtureA")
    expect(await outcome(homes, helperOperands(run, a, "retire", { grant }))).toBe("FixtureA")
    // H-HELPER-TARGET: a caller in A's environment names B.
    expect(await outcome(homes, helperOperands(run, a, "inspect", { target: b }))).toBe("FixtureB")
    // The containment refusal's one foreign root binds only with its allowance, and only another created home's.
    const foreign = helperOperands(run, a, "renew", { target: b, foreign: { flag: "--data-root", from: a } })
    expect(await outcome(homes, foreign)).toBe("FixtureB")
    expect(await outcome(homes, { ...foreign, allow: [] })).toContain("--data-root is not its target's own")
    expect(await outcome(homes, helperOperands(run, a, "renew", { target: b, foreign: { flag: "--data-root", from: b } })))
      .toBe("An allowance this launch did not need")
    expect(await outcome(homes, { ...foreign, allow: [{ type: "foreign-root", flag: "--state-root", from: a }] }))
      .toContain("--data-root is not its target's own")
    // The confusable channel: a fixture name with its allowance; without it, or not a fixture name, refused.
    const other = helperOperands(run, a, "renew", { target: b, channel: "FixtureOther" })
    expect(await outcome(homes, other)).toBe("FixtureB")
    expect(await outcome(homes, { ...other, allow: [] })).toContain("channel is not the run's")
    expect(await outcome(homes, helperOperands(run, a, "renew", { target: b, channel: "other" }))).toContain("channel is not the run's")
    // An allowance no departure needs is a plan error.
    expect(await outcome(homes, helperOperands(run, a, "renew", { live: true }))).toBe("An allowance this launch did not need")
  })
})

test("a root variant binds only by its typed allowance: inside the target, through links made here, to a root, base or fixture folder", async () => {
  await using(async ({ run, homes, a, b }) => {
    const at = (...parts: string[]) => path.join(b.roots.home, ...parts)
    const made = await homes.fixtureEntries(b, [
      { path: at("xdg-data") }, { path: at("xdg-data", "opencode") },
      { path: at("state-alias"), link: b.roots.state },
      { path: at("linked-data") }, { path: at("linked-data", "opencode"), link: b.roots.data },
    ])
    const bind = (variant: Partial<Record<"--data-root" | "--state-root" | "--config-root", string>>) =>
      outcome(homes, helperOperands(run, a, "inspect", { target: b, variant }))
    // Valid but different: a base folder, a fixture folder, a link made here to a root, (Windows) another case.
    expect(await bind({ "--data-root": at("data") })).toBe("FixtureB")
    expect(await bind({ "--config-root": at("config") })).toBe("FixtureB")
    expect(await bind({ "--data-root": at("xdg-data", "opencode"), "--state-root": at("state-alias") })).toBe("FixtureB")
    expect(await bind({ "--data-root": at("linked-data", "opencode") })).toBe("FixtureB")
    if (windows) expect(await bind({ "--state-root": path.join(at("state"), "OPENCODE") })).toBe("FixtureB")
    expect(await outcome(homes, escapeOperands(run, b, "disable-startup", { stateVariant: at("state") }))).toBe("FixtureB")
    // The same departure without its allowance, or with one for another flag, is refused; an unused one is a plan error.
    const variant = helperOperands(run, a, "inspect", { target: b, variant: { "--data-root": at("data") } })
    expect(await outcome(homes, { ...variant, allow: [] })).toContain("--data-root is not its target's own")
    expect(await outcome(homes, { ...variant, allow: [{ type: "root-variant", flag: "--state-root", value: at("data") }] }))
      .toContain("--data-root is not its target's own")
    expect(await outcome(homes, { ...helperOperands(run, a, "inspect", { target: b }),
      allow: [{ type: "root-variant", flag: "--data-root", value: at("data") }] })).toBe("An allowance this launch did not need")
    // Outside the target, unnormalised, through a link not made here, or to a folder that is none of those: refused.
    expect(await bind({ "--data-root": a.roots.data })).toContain("inside its target home")
    expect(await bind({ "--data-root": [at("data"), "..", "data"].join(path.sep) })).toContain("normalized")
    await linkTo(b.roots.data, at("stranger"))
    expect(await bind({ "--data-root": at("stranger") })).toContain("plain folder or a link made here")
    await unlinkFolder(at("stranger"))
    await mkdir(at("stray"))
    expect(await bind({ "--data-root": at("stray") })).toContain("resolves to no root")
    await rmdir(at("stray"))
    // Never the database.
    const plain = helperOperands(run, a, "inspect", { target: b })
    const database = at("data", "Other.db")
    expect(await outcome(homes, { args: plain.args.map((item, index) => (plain.args[index - 1] === "--database" ? database : item)),
      allow: [{ type: "root-variant", flag: "--data-root", value: database }] })).toContain("--database is not its target's own")
    // A link at a made link's name that is not that object, though it names the same folder, does not bind.
    await unlinkFolder(at("state-alias"))
    await linkTo(b.roots.state, at("state-alias"))
    expect(await bind({ "--state-root": at("state-alias") })).toContain("plain folder or a link made here")
    // A made fixture folder replaced by another folder at its name does not bind either.
    await rename(at("xdg-data", "opencode"), at("xdg-data", "opencode-moved"))
    await mkdir(at("xdg-data", "opencode"))
    expect(await bind({ "--data-root": at("xdg-data", "opencode") })).toContain("resolves to no root")
    await rmdir(at("xdg-data", "opencode"))
    await rename(at("xdg-data", "opencode-moved"), at("xdg-data", "opencode"))
    await unlinkFolder(at("state-alias"))
    // Once removed, a link made here no longer binds.
    await homes.removeFixtureEntries(made)
    expect(await bind({ "--state-root": at("state-alias") })).not.toBe("FixtureB")
  })
})

test("only a home this controller created binds: a foreign, aliased, redirected or replaced target is refused", async () => {
  await using(async ({ run, homes, a, b }) => {
    // A Fixture-named folder in the run root the controller never created.
    const stranger = { roots: homeRoots(run.root, "FixtureC") } as Home
    for (const folder of Object.values(stranger.roots).filter((item) => !item.endsWith(".db"))) await mkdir(folder, { recursive: true })
    expect(await outcome(homes, { args: helperArgs(run, stranger, "renew"), allow: [] })).toContain("names no home this controller created")
    // The controller's own alias of A is a start fixture, never a helper target.
    const alias = await homes.aliasHome(a, "FixtureAlias")
    expect(await outcome(homes, { args: helperArgs(run, alias, "renew"), allow: [] })).toContain("names no home this controller created")
    // B's state folder redirected through a link to another folder of the same shape: refused at its spelling.
    const moved = path.join(path.dirname(b.roots.state), "moved")
    await rename(b.roots.state, moved)
    await linkTo(moved, b.roots.state)
    expect(await outcome(homes, helperOperands(run, b, "renew"))).not.toBe("FixtureB")
    await unlinkFolder(b.roots.state)
    await rename(moved, b.roots.state)
    expect(await outcome(homes, helperOperands(run, b, "renew"))).toBe("FixtureB")
    // B's folder replaced by an exact copy under the same name: the spelling and tuple match, the object does not.
    await rename(b.roots.home, `${b.roots.home}-moved`)
    await cp(`${b.roots.home}-moved`, b.roots.home, { recursive: true })
    expect(await outcome(homes, helperOperands(run, b, "renew"))).toBe("The helper's home is not the folder object this controller created")
  })
})

test("the vault is the run's; the escape's absent sibling binds only with its allowance and only while absent", async () => {
  await using(async ({ run, homes, a }) => {
    const sibling = escapeOperands(run, a, "disable-startup", { absentVault: true })
    expect(sibling.args).toContain(`${run.vault}Other`)
    expect(await outcome(homes, sibling)).toBe("FixtureA")
    expect(await outcome(homes, { ...sibling, allow: [] })).toContain("vault is not the run's")
    const elsewhere = { ...sibling, args: sibling.args.map((item) => (item === `${run.vault}Other` ? path.join(run.root, "VaultElse") : item)) }
    expect(await outcome(homes, elsewhere)).toContain("vault is not the run's")
    await mkdir(`${run.vault}Other`)
    expect(await outcome(homes, sibling)).toContain("vault is not the run's")
  })
})

test("a running target needs its row's allowance: live-target for a helper, the false attestation for the escape", async () => {
  await using(async ({ run, homes, a, b }) => {
    // A registration file is how a running home is seen; the controller's own live children count too.
    await writeFile(a.registration, "{}")
    expect(await outcome(homes, helperOperands(run, b, "renew", { target: a }))).toBe("The helper's target is not proved stopped")
    expect(await outcome(homes, helperOperands(run, b, "renew", { target: a, live: true }))).toBe("FixtureA")
    expect(await outcome(homes, escapeOperands(run, a, "disable-startup"))).toBe("The helper's target is not proved stopped")
    expect(await outcome(homes, escapeOperands(run, a, "disable-startup", { falseAttestation: true }))).toBe("FixtureA")
    // A live-target allowance does not stand in for the escape's attestation, nor the reverse.
    expect(await outcome(homes, { ...escapeOperands(run, a, "disable-startup"), allow: [{ type: "live-target" }] }))
      .toBe("The helper's target is not proved stopped")
    await rm(a.registration)
    expect(await outcome(homes, escapeOperands(run, a, "disable-startup", { falseAttestation: true }))).toBe("An allowance this launch did not need")
  })
})

test("a present registration binds as crashed only after this controller's own kill of the target's latest boot", async () => {
  await using(async ({ run, homes, a, b }) => {
    // A registration this controller never saw a kill leave: the crashed-target allowance proves nothing and refuses.
    await writeFile(a.registration, JSON.stringify({ url: "http://127.0.0.1:9", pid: 4242 }))
    const crashed = "A crashed-target helper needs this controller's own killed, exited latest boot of that home"
    expect(await outcome(homes, helperOperands(run, b, "renew", { target: a, crashedTarget: true }))).toBe(crashed)
    expect(await outcome(homes, escapeOperands(run, a, "disable-startup", { crashedTarget: true }))).toBe(crashed)
    // It stands in for neither running-target allowance, nor they for it.
    expect(await outcome(homes, { ...escapeOperands(run, a, "disable-startup"), allow: [{ type: "crashed-target" }] })).toBe(crashed)
    expect(await outcome(homes, helperOperands(run, b, "renew", { target: a, live: true }))).toBe("FixtureA")
    // With no registration at all it is a plan error, like any allowance a launch does not use.
    await rm(a.registration)
    expect(await outcome(homes, helperOperands(run, b, "renew", { target: a, crashedTarget: true }))).toBe("An allowance this launch did not need")
    expect(await outcome(homes, escapeOperands(run, a, "disable-startup", { crashedTarget: true }))).toBe("An allowance this launch did not need")
  })
})

test("the fixture-ancestry helper carries only the crashed-target allowance, bound with its exact operands", async () => {
  await using(async ({ homes, a, b }) => {
    const carried = helperLaunch(homes, b, "renew", { target: a, fixtureAncestry: true, crashedTarget: true }).launch
    expect(carried.operands?.allow).toEqual([{ type: "crashed-target" }])
    expect(helperLaunch(homes, b, "renew", { target: a, fixtureAncestry: true }).launch.operands?.allow).toEqual([])
    // Any other departure stays off the fixture child, and no other plan takes an allowance.
    expect(() => helperLaunch(homes, b, "renew", { target: a, fixtureAncestry: true, live: true })).toThrow("exact fixture operands")
    expect(() => controlled(homes, { type: "boot", fixtureAncestry: true }, { allow: [{ type: "crashed-target" }] }))
      .toThrow("Only a helper plan takes an allowance")
    expect(() => controlled(homes, { type: "helper", fixtureAncestry: true, args: [] }, { allow: [{ type: "live-target" }] }))
      .toThrow("Only a helper plan takes an allowance")
  })
})

test("the operands are exactly the action's set; anything else is refused before any spawn", async () => {
  await using(async ({ run, homes, a }) => {
    const own = helperOperands(run, a, "renew")
    const without = (flag: string) => {
      const at = own.args.indexOf(flag)
      return { ...own, args: [...own.args.slice(0, at), ...own.args.slice(at + 2)] }
    }
    expect(await outcome(homes, without("--database"))).toContain("exact set")
    expect(await outcome(homes, { ...own, args: [...own.args, "--vault", run.vault] })).toContain("exact set")
    expect(await outcome(homes, { ...own, args: [...own.args, "--confirm-stopped"] })).toContain("exact set")
    expect(await outcome(homes, { ...own, args: ["wipe", ...own.args.slice(1)] })).toContain("Not a stopped-home helper")
    const escape = escapeOperands(run, a, "enable-startup")
    expect(await outcome(homes, { ...escape, args: escape.args.filter((item) => item !== "--confirm-stopped") })).toContain("exact set")
    const retire = helperOperands(run, a, "retire", { grant })
    expect(await outcome(homes, retire)).toBe("FixtureA")
    expect(await outcome(homes, { ...retire, args: retire.args.map((item) => (item === grant ? "grt_short" : item)) })).toContain("exact grant")
    // Through Homes.helper: N's CLI entry without operands, or with an argv other than its operands, never spawns.
    const entry = path.join(run.build, "packages", "cli", "script", "interlink-peer.ts")
    const refused = (launch: Parameters<Homes["helper"]>[1]) => homes.helper(a, launch).then(() => "spawned", (error: Error) => error.message)
    expect(await refused({ argv: cliArgv(run, "script/interlink-peer.ts", own.args), entry })).toContain("must carry its operands")
    expect(await refused({ argv: cliArgv(run, "script/interlink-peer.ts", without("--database").args), entry, operands: own }))
      .toContain("argv is not its bound operands")
    const foreign = helperOperands(run, a, "renew", { foreign: { flag: "--state-root", from: a } })
    expect(await refused({ argv: cliArgv(run, "script/interlink-peer.ts", foreign.args), entry, operands: foreign }))
      .toBe("An allowance this launch did not need")
  })
})

test("the child's own check: a created home passes; a named-alike, rewired, linked or outside folder does not", async () => {
  await using(async ({ run, homes, a, b }) => {
    const { ServiceConfig } = await import("../../../../../cli/src/services/service-config")
    const name = ServiceConfig.filename(run.channel)
    expect(await createdFixtureHome(run.root, a.roots.home, name)).toBe(true)
    expect(await createdFixtureHome(run.root, b.roots.home, name)).toBe(true)
    // A Fixture-named sibling with the folder tuple but no controller service config.
    const stranger = homeRoots(run.root, "FixtureC")
    for (const folder of [stranger.data, stranger.state, stranger.config]) await mkdir(folder, { recursive: true })
    expect(await createdFixtureHome(run.root, stranger.home, name)).toBe(false)
    // The same, given B's service config verbatim: it names B's database, not its own.
    await cp(b.serviceConfig, path.join(stranger.config, name))
    expect(await createdFixtureHome(run.root, stranger.home, name)).toBe(false)
    // The controller's alias of A is a link, not a created home; A itself, reached by its real path, is.
    const alias = await homes.aliasHome(a, "FixtureAlias")
    expect(await createdFixtureHome(run.root, alias.roots.home, name)).toBe(false)
    // B with its state tuple redirected through a link.
    const moved = path.join(path.dirname(b.roots.state), "moved")
    await rename(b.roots.state, moved)
    await linkTo(moved, b.roots.state)
    expect(await createdFixtureHome(run.root, b.roots.home, name)).toBe(false)
    await unlinkFolder(b.roots.state)
    await rename(moved, b.roots.state)
    // A created home judged against another run root.
    expect(await createdFixtureHome(path.dirname(run.root), b.roots.home, name)).toBe(false)
    expect(await createdFixtureHome(run.root, b.roots.home, name)).toBe(true)
  })
})
