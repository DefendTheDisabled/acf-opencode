import { expect, test } from "bun:test"
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
// The helper's own test wrapper of its store (the labelled Windows walk stub); the CLI imports no Core module itself.
import { peerStore } from "../../server/test/fixture/interlink-peer-store"

const windows = process.platform === "win32"
const { run } = await import("../script/interlink-peer")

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
  return { state, data, config, vault, database, args, lookup: path.join(state, "interlink-peer.json") }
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
  expect((await run(["enroll", ...f.args])) as unknown).toEqual({ ...(first as object), reused: true })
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
