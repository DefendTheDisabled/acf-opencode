import { expect, test } from "bun:test"
import { mkdtempSync, rmdirSync } from "node:fs"
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
// The helper's own test wrapper of its store (the labelled Windows walk stub); the CLI imports no Core module itself.
import { peerStore } from "../../server/test/fixture/interlink-peer-store"
import { registrationLiveness } from "@opencode/client/service-liveness"

const windows = process.platform === "win32"
const { run } = await import("../script/interlink-peer")

/** Windows case twins need an empty folder made case-sensitive (fsutil), a capability reported as a skip when absent. */
async function sensitiveFolder(folder: string) {
  await mkdir(folder)
  if (!windows) return folder
  const enabled = Bun.spawnSync(["fsutil.exe", "file", "setCaseSensitiveInfo", folder, "enable"])
  if (enabled.exitCode !== 0) throw new Error(`Per-folder case sensitivity could not be enabled: ${enabled.stdout}`)
  return folder
}
const caseSensitiveFolders =
  !windows ||
  (() => {
    // A folder this probe itself created, removed only if it did, and never recursively.
    let probe: string | undefined
    try {
      probe = mkdtempSync(path.join(tmpdir(), "peer-case-capability-"))
      return Bun.spawnSync(["fsutil.exe", "file", "setCaseSensitiveInfo", probe, "enable"]).exitCode === 0
    } catch {
      return false
    } finally {
      if (probe !== undefined) rmdirSync(probe)
    }
  })()

async function fixture(root: string, label: string) {
  const home = path.join(root, label)
  const state = path.join(home, "state", "opencode")
  const data = path.join(home, "data", "opencode")
  const config = path.join(home, "config", "opencode")
  const database = path.join(data, "Fixture.db")
  const vault = path.join(root, "Fixture-vault")
  for (const dir of [state, data, config]) await mkdir(dir, { recursive: true })
  await writeFile(path.join(config, "service-local.json"), JSON.stringify({ env: { OPENCODE_DB: database } }))
  const args = [
    "--home-root",
    home,
    "--data-root",
    data,
    "--state-root",
    state,
    "--config-root",
    config,
    "--database",
    database,
    "--vault",
    vault,
    "--channel",
    "local",
  ]
  return { home, state, data, config, vault, database, args, lookup: path.join(state, "interlink-peer.json") }
}

function check(name: string, perform: (root: string) => Promise<void>) {
  test(name, async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), "Fixture-peer-helper-"))
    // Windows success paths in this file use the labelled test-only walk stub; the custody test turns it off.
    peerStore.stubWalk = true
    try {
      await perform(root)
    } finally {
      peerStore.stubWalk = false
      if (!windows) await chmod(root, 0o700)
      await rm(root, { recursive: true, force: true })
    }
  })
}

check("N-T-HELPER custody: the CLI's enroll names the unsafe vault folder and writes nothing", async (root) => {
  const a = await fixture(root, "Fixture-A")
  if (windows)
    peerStore.stubWalk = false // The real walk meets the fixture's own inherited-Modify folder.
  else await chmod(root, 0o757)
  const message = await run(["enroll", ...a.args]).then(
    (value) => `unexpected ${JSON.stringify(value)}`,
    (error: Error) => error.message,
  )
  expect(message).toContain("The vault's folder chain is not safe at")
  expect(message).toContain("other accounts can write to the ancestor")
  expect(await readdir(root)).toEqual(["Fixture-A"])
})

check(
  "N-T-HELPER/N-T-RENEW: explicit B with A ambient, reuse, renew, exact original-grant replay after G2",
  async (root) => {
    const a = await fixture(root, "Fixture-A")
    const b = await fixture(root, "Fixture-B")
    const old = process.env.OPENCODE_DB
    process.env.OPENCODE_DB = a.database
    try {
      const first = await run(["enroll", ...b.args])
      if (
        typeof first !== "object" ||
        !("type" in first) ||
        first.type !== "enrolled" ||
        !("reference" in first) ||
        typeof first.reference !== "object"
      )
        throw new Error("Expected enrollment")
      const ref = first.reference
      expect(first).toMatchObject({ generation: "1", reused: false })
      expect(await readdir(a.state)).toEqual([])
      expect(JSON.parse(await readFile(b.lookup, "utf8"))).toEqual(ref)
      expect(await run(["inspect", ...b.args])).toMatchObject({ type: "inspected", generation: "1" })
      expect(await run(["enroll", ...b.args])).toMatchObject({ generation: "1", reference: ref, reused: true })
      expect(await run(["renew", ...b.args])).toMatchObject({
        generation: "2",
        serviceID: ref.serviceID,
        homeGrantID: ref.homeGrantID,
      })
      expect(JSON.parse(await readFile(b.lookup, "utf8"))).toEqual(ref)
      const ended = await run(["retire", ...b.args, "--grant", ref.homeGrantID])
      expect(ended).toMatchObject({
        type: "retired",
        generation: "3",
        serviceID: ref.serviceID,
        homeGrantID: ref.homeGrantID,
      })
      expect(await run(["enroll", ...b.args])).toMatchObject({ generation: "4", reused: false })
      const fresh = JSON.parse(await readFile(b.lookup, "utf8"))
      expect(fresh.homeGrantID).not.toEqual(ref.homeGrantID)
      expect(fresh.serviceID).not.toEqual(ref.serviceID)
      if (typeof ended !== "object" || !("revokedAt" in ended)) throw new Error("Expected a retained retirement result")
      expect(await run(["retire", ...b.args, "--grant", ref.homeGrantID])).toEqual({
        ...ended,
        generation: "4",
      })
      expect(JSON.parse(await readFile(b.lookup, "utf8"))).toEqual(fresh)
    } finally {
      if (old === undefined) delete process.env.OPENCODE_DB
      else process.env.OPENCODE_DB = old
    }
  },
)

check("N-T-HELPER: an enrolled home cannot choose an alternate vault to evade the same lease", async (root) => {
  const f = await fixture(root, "Fixture")
  const first = await run(["enroll", ...f.args])
  expect(first).toMatchObject({ type: "enrolled", generation: "1" })
  const lookup = await readFile(f.lookup, "utf8")
  const alternate = path.join(root, "Fixture-other-vault")
  const withAlternate = f.args.map((argument) => (argument === f.vault ? alternate : argument))
  for (const action of ["enroll", "renew", "repair-permissions"])
    await expect(run([action, ...withAlternate])).rejects.toThrow("existing reference names a different vault")
  expect(await readdir(root)).not.toContain(path.basename(alternate))
  expect(await readFile(f.lookup, "utf8")).toBe(lookup)
  // Opposite: the exact recorded vault proceeds through the same lease and reuses the grant.
  expect((await run(["enroll", ...f.args])) as unknown).toEqual({
    ...(first as object),
    reused: true,
    accountIdentity: "reused",
  })
  // A different home may use that alternate vault: the refusal is the home's recorded custody, not the path.
  const other = await fixture(root, "Fixture-other")
  const otherArgs = other.args.map((argument) => (argument === other.vault ? alternate : argument))
  expect(await run(["enroll", ...otherArgs])).toMatchObject({ type: "enrolled", generation: "1", reused: false })
})

check(
  "N-T-HELPER/C-4: a copied home cannot use the original grant; its fresh enrollment leaves the original intact",
  async (root) => {
    const f = await fixture(root, "Fixture")
    const original = (await run(["enroll", ...f.args])) as { reference: { serviceID: string; homeGrantID: string } }
    const copyRoot = path.join(root, "Fixture-copy")
    await cp(path.join(root, "Fixture"), copyRoot, { recursive: true })
    const copy = await fixture(root, "Fixture-copy") // Points the copy's saved DB at its own data folder.
    const copiedLookup = JSON.parse(await readFile(copy.lookup, "utf8"))
    expect(copiedLookup).toEqual(original.reference) // Byte copy names the original home.
    await expect(run(["inspect", ...copy.args])).rejects.toThrow("does not name this commissioned home and vault")
    const fresh = (await run(["enroll", ...copy.args])) as { reference: { serviceID: string; homeGrantID: string } }
    expect(fresh).toMatchObject({ type: "enrolled", generation: "2", reused: false })
    expect(fresh.reference.serviceID).not.toBe(original.reference.serviceID)
    expect(fresh.reference.homeGrantID).not.toBe(original.reference.homeGrantID)
    expect(JSON.parse(await readFile(f.lookup, "utf8"))).toEqual(original.reference)
    expect(await run(["inspect", ...f.args])).toMatchObject({
      serviceID: original.reference.serviceID,
      observation: "The reference matches its verified home grant.",
    })
  },
)

check(
  "N-T-HELPER: refuse a wrong saved DB and any exact registration without leak or reference mutation",
  async (root) => {
    const f = await fixture(root, "Fixture")
    const config = path.join(f.config, "service-local.json")
    await writeFile(config, JSON.stringify({ env: { OPENCODE_DB: path.join(f.data, "other.db") } }))
    await expect(run(["enroll", ...f.args])).rejects.toThrow("declared database")
    // Both refusals come from the read-only preflight: no vault, lease or diagnostic was created first.
    expect([await readdir(f.state), await readdir(root)]).toEqual([[], ["Fixture"]])
    await writeFile(config, JSON.stringify({ env: { OPENCODE_DB: f.database } }))
    const reg = path.join(f.state, "service-local.json")
    const original = '{"pid":1,"password":"Fixture-password-000000"}'
    await writeFile(reg, original)
    const refused = await run(["enroll", ...f.args]).catch((error: Error) => error.message)
    expect(refused).toContain("service-local.json")
    expect(refused).not.toContain("Fixture-password-000000")
    expect(await readFile(reg, "utf8")).toBe(original)
    expect([await readdir(f.state), await readdir(root)]).toEqual([["service-local.json"], ["Fixture"]])
  },
)

check(
  "N-T-HELPER: every target operand is explicit; a missing, relative or uncontained one refuses before any write",
  async (root) => {
    const f = await fixture(root, "Fixture")
    const flags = ["--home-root", "--data-root", "--state-root", "--config-root", "--database", "--vault", "--channel"]
    const without = (flag: string) => {
      const at = f.args.indexOf(flag)
      return [...f.args.slice(0, at), ...f.args.slice(at + 2)]
    }
    const replaced = (flag: string, value: string) => f.args.map((item, at) => (f.args[at - 1] === flag ? value : item))
    const attempts = [
      ...flags.map(without),
      replaced("--state-root", "state/opencode"),
      replaced("--vault", "Fixture-vault"),
      replaced("--data-root", root),
      replaced("--database", path.join(root, "outside.db")),
      replaced("--channel", "../local"),
      [...f.args, "--grant", "grt_0000000000000000000000"],
    ]
    for (const args of attempts) await expect(run(["enroll", ...args])).rejects.toThrow()
    expect((await readdir(root)).sort()).toEqual(["Fixture"])
    expect(await readdir(f.state)).toEqual([])
    expect(await run(["enroll", ...f.args])).toMatchObject({ type: "enrolled", generation: "1" })
  },
)

check(
  "N-T-ESCAPE: disable/enable-startup name only the home, its state folder, the vault and the channel",
  async (root) => {
    const f = await fixture(root, "Fixture")
    const other = await fixture(root, "Fixture-other")
    await run(["enroll", ...f.args])
    const original = await readFile(f.lookup)
    const escape = (action: string, overrides: Record<string, string> = {}, extra: string[] = []) => {
      const operands = { "--home-root": f.home, "--state-root": f.state, "--vault": f.vault, "--channel": "local" }
      return [action, ...Object.entries({ ...operands, ...overrides }).flat(), ...extra, "--confirm-stopped"]
    }
    const unchanged = async (bytes: Buffer) => expect((await readFile(f.lookup)).equals(bytes)).toBe(true)
    // A live service of the actual channel is found whatever channel is named, by the escape and the helper alike.
    const live = path.join(f.state, "service-local.json")
    await writeFile(live, "{}")
    const otherChannel = f.args.map((item, at) => (f.args[at - 1] === "--channel" ? "other" : item))
    await expect(run(["renew", ...otherChannel])).rejects.toThrow("service-local.json")
    await expect(run(escape("disable-startup", { "--channel": "other" }))).rejects.toThrow("service-local.json")
    await rm(live)
    // On Windows the same registration listed in another case is still that file, and still refuses.
    if (windows) {
      const variant = path.join(f.state, "SERVICE-local.JSON")
      await writeFile(variant, "{}")
      await expect(run(["renew", ...otherChannel])).rejects.toThrow("SERVICE-local.JSON")
      await expect(run(escape("disable-startup", { "--channel": "other" }))).rejects.toThrow("SERVICE-local.JSON")
      await rm(variant)
    }
    await unchanged(original)
    // The data and config folders moved aside, as during a repair: the escape does not need them.
    await rename(path.join(f.home, "data"), path.join(f.home, "data-aside"))
    await rename(path.join(f.home, "config"), path.join(f.home, "config-aside"))
    // Refused: an operand the escape does not use, a state folder of another home, a present registration.
    await expect(run(escape("disable-startup", {}, ["--data-root", f.data]))).rejects.toThrow("interlink-peer <")
    await expect(run(escape("disable-startup", { "--state-root": other.state }))).rejects.toThrow(
      "The state folder does not belong to the commissioned home",
    )
    const registration = path.join(f.state, "service-local.json")
    await writeFile(registration, "{}")
    await expect(run(escape("disable-startup"))).rejects.toThrow(
      `${JSON.stringify(registration)} is present, and the process it records is not proved gone`,
    )
    // Refused, and not the same: a registration whose recorded process is alive.
    await writeFile(registration, JSON.stringify({ url: "http://127.0.0.1:1", pid: process.pid }))
    await expect(run(escape("disable-startup"))).rejects.toThrow("is not proved gone")
    await unchanged(original)
    // Valid: a crashed service's registration, whose recorded process is gone, stays where it is; with nothing else
    // resolvable, disable, then enable.
    const ended = Bun.spawn([process.execPath, "--version"], { stdout: "ignore", stderr: "ignore", windowsHide: true })
    await ended.exited
    const crashed = JSON.stringify({ url: "http://127.0.0.1:1", pid: ended.pid })
    await writeFile(registration, crashed)
    expect(await registrationLiveness(registration)).toBe("dead")
    expect(await run(escape("disable-startup"))).toMatchObject({
      format: 1,
      kind: "disabled-startup",
      channel: "local",
    })
    const marker = await readFile(f.lookup)
    // Refused: enabling for another channel than the marker's leaves the marker in place.
    await expect(run(escape("enable-startup", { "--channel": "other" }))).rejects.toThrow("Wrong disabled target")
    await unchanged(marker)
    expect(await run(escape("enable-startup"))).toMatchObject({ type: "enabled" })
    await unchanged(original)
    expect(await readFile(registration, "utf8")).toBe(crashed)
    await rm(registration)
  },
)

test.skipIf(!caseSensitiveFolders)(
  "N-T-ESCAPE: a case-twin home's state is another home's, refused unchanged; an alias of the right state is accepted",
  async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), "Fixture-peer-helper-"))
    peerStore.stubWalk = true
    try {
      // Two stopped homes whose names differ only in case (Windows: inside a case-sensitive folder), both enrolled.
      const folder = await sensitiveFolder(path.join(root, "twins"))
      const first = await fixture(folder, "Fixture-twin")
      const second = await fixture(folder, "fixture-twin")
      for (const home of [first, second])
        expect(await run(["enroll", ...home.args])).toMatchObject({ type: "enrolled", reused: false })
      const before = await Promise.all([first, second].map((home) => readFile(home.lookup)))
      const escape = (action: string, state: string) => [
        action,
        ...["--home-root", first.home, "--state-root", state, "--vault", first.vault, "--channel", "local"],
        "--confirm-stopped",
      ]
      await expect(run(escape("disable-startup", second.state))).rejects.toThrow(
        "The state folder does not belong to the commissioned home",
      )
      expect(await Promise.all([first, second].map((home) => readFile(home.lookup)))).toEqual(before)
      // Opposite: the right state named through an alias resolves to it, and the escape proceeds and restores.
      const alias = path.join(root, "Fixture-state-alias")
      await symlink(first.state, alias, windows ? "junction" : "dir")
      expect(await run(escape("disable-startup", alias))).toMatchObject({ kind: "disabled-startup" })
      expect(await run(escape("enable-startup", alias))).toMatchObject({ type: "enabled" })
      expect(await Promise.all([first, second].map((home) => readFile(home.lookup)))).toEqual(before)
    } finally {
      peerStore.stubWalk = false
      if (!windows) await chmod(root, 0o700)
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(windows)(
  "N-T-ESCAPE (Linux): a home whose name ends in a backslash is another home; its own state is accepted",
  async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), "Fixture-peer-helper-"))
    try {
      // A trailing backslash is part of a Linux name, not a separator: these are two homes, both enrolled.
      const plain = await fixture(root, "Fixture-home")
      const marked = await fixture(root, "Fixture-home\\")
      for (const home of [plain, marked])
        expect(await run(["enroll", ...home.args])).toMatchObject({ type: "enrolled", reused: false })
      const before = await Promise.all([plain, marked].map((home) => readFile(home.lookup)))
      const escape = (action: string, state: string) => [
        action,
        ...["--home-root", marked.home, "--state-root", state, "--vault", marked.vault, "--channel", "local"],
        "--confirm-stopped",
      ]
      await expect(run(escape("disable-startup", plain.state))).rejects.toThrow(
        "The state folder does not belong to the commissioned home",
      )
      expect(await Promise.all([plain, marked].map((home) => readFile(home.lookup)))).toEqual(before)
      // Opposite: the backslash-named home's own state is its own, and the escape disables and restores it.
      expect(await run(escape("disable-startup", marked.state))).toMatchObject({ kind: "disabled-startup" })
      expect(await run(escape("enable-startup", marked.state))).toMatchObject({ type: "enabled" })
      expect(await Promise.all([plain, marked].map((home) => readFile(home.lookup)))).toEqual(before)
    } finally {
      await chmod(root, 0o700)
      await rm(root, { recursive: true, force: true })
    }
  },
)

check(
  "N-T-HELPER: retirement takes the config and database folders as declared; enroll and renew still resolve them",
  async (root) => {
    const f = await fixture(root, "Fixture")
    const { reference } = (await run(["enroll", ...f.args])) as { reference: { homeGrantID: string } }
    const gone = f.args.map((item, at) =>
      f.args[at - 1] === "--database" ? path.join(f.data, "gone", "Fixture.db") : item,
    )
    await expect(run(["enroll", ...gone])).rejects.toThrow("Could not resolve the database folder.")
    await rename(f.config, `${f.config}-aside`)
    await expect(run(["renew", ...gone])).rejects.toThrow("Could not resolve --config-root.")
    expect(await run(["retire", ...gone, "--grant", reference.homeGrantID])).toMatchObject({
      type: "retired",
      homeGrantID: reference.homeGrantID,
      savedDatabase: {
        type: "unavailable",
        observation: "The target's config folder is not available, so its saved database setting was not read.",
      },
    })
  },
)

check(
  "N-T-HELPER target: data and state must be the opencode folders native resolves; every layout of those passes",
  async (root) => {
    const f = await fixture(root, "Fixture")
    const replaced = (args: string[], flag: string, value: string) =>
      args.map((item, at) => (args[at - 1] === flag ? value : item))
    // The named failure: a live, never-enrolled home. Its raw state base lists no registration, so the stopped check
    // passed, and the reference went to <base>/interlink-peer.json, which native never reads (it reads <base>/opencode).
    const registration = path.join(f.state, "service-local.json")
    await writeFile(registration, '{"pid":1}')
    for (const [flag, raw] of [
      ["--state-root", path.dirname(f.state)],
      ["--data-root", path.dirname(f.data)],
    ] as const)
      for (const action of ["enroll", "inspect", "renew", "repair-permissions"])
        await expect(run([action, ...replaced(f.args, flag, raw)])).rejects.toThrow(
          `${flag} must be the "opencode" folder inside its base folder, as OpenCode itself resolves it; ${JSON.stringify(raw)} is not.`,
        )
    expect([await readdir(root), await readdir(path.dirname(f.state))]).toEqual([["Fixture"], ["opencode"]])
    // The actual state folder shows the live registration.
    await expect(run(["enroll", ...f.args])).rejects.toThrow(JSON.stringify(registration))
    await rm(registration)

    // Valid but different: base folders with other names (a config folder named freely, as OPENCODE_CONFIG_DIR
    // allows), the state folder reached through an alias and (Windows) in another case, and an `opencode` folder that
    // is a link to another name. Each passes the rule and reaches native's own files.
    const layout = async (label: string, linked: boolean) => {
      const home = path.join(root, label)
      const data = path.join(home, "xdg data", "opencode")
      const state = path.join(home, "Local State", "opencode")
      const store = linked ? path.join(home, "state-store") : state
      const config = path.join(home, "settings")
      for (const dir of [data, store, path.dirname(state), config]) await mkdir(dir, { recursive: true })
      if (linked) await symlink(store, state, windows ? "junction" : "dir")
      const vault = path.join(root, "Fixture-vault")
      const database = path.join(data, "Fixture.db")
      const args = ["--home-root", home, "--data-root", data, "--state-root", state, "--config-root", config]
      return {
        home,
        data,
        state,
        store,
        args: [...args, "--database", database, "--vault", vault, "--channel", "local"],
      }
    }
    const plain = await layout("Fixture-layout", false)
    const { reference } = (await run(["enroll", ...plain.args])) as { reference: { homeGrantID: string } }
    expect(JSON.parse(await readFile(path.join(plain.state, "interlink-peer.json"), "utf8"))).toEqual(reference)
    const alias = path.join(plain.home, "state-alias")
    await symlink(plain.state, alias, windows ? "junction" : "dir")
    for (const spelling of [alias, ...(windows ? [plain.state.toUpperCase()] : [])])
      expect(await run(["inspect", ...replaced(plain.args, "--state-root", spelling)])).toMatchObject({
        type: "inspected",
        reference: "present",
        observation: "The reference matches its verified home grant.",
      })
    const linked = await layout("Fixture-linked", true)
    const placed = (await run(["enroll", ...linked.args])) as { reference: object }
    // The receipt names the folders it bound and the file it wrote, resolved: here the link's own target.
    const store = await realpath(linked.store)
    expect(placed).toMatchObject({
      bound: { dataRoot: await realpath(linked.data), stateRoot: store },
      lookup: path.join(store, "interlink-peer.json"),
    })
    expect(JSON.parse(await readFile(path.join(linked.store, "interlink-peer.json"), "utf8"))).toEqual(placed.reference)
    // Retirement keeps the folders its grant binds: a raw base is refused by that binding, not by this rule.
    const grant = reference.homeGrantID
    const ended = run(["retire", ...replaced(plain.args, "--state-root", path.dirname(plain.state)), "--grant", grant])
    await expect(ended).rejects.toThrow("does not bind these actual folders")
    expect(await run(["retire", ...plain.args, "--grant", grant])).toMatchObject({
      type: "retired",
      homeGrantID: grant,
    })
  },
)
