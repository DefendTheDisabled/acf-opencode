// CP-ocp-115: K's copy step's byte copy (Homes.copy), on a synthetic stopped home in a temporary root. No process runs.
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { copyEnvironment, type Home, Homes, jsonChanges, redactedDigest } from "./home"
import { canonical, type Run } from "./manifest"

async function fixture() {
  const parent = await canonical(await mkdtemp(path.join(os.tmpdir(), "cp115-copy-")), "folder")
  const root = path.join(parent, "FixtureRun")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(path.join(root, "private"), { recursive: true })
  const run = {
    root,
    privateDir: path.join(root, "private"),
    vault: path.join(root, "Vault"),
    channel: "local",
    id: "FixtureRunID",
    path: [path.dirname(process.execPath)],
    systemRoot: process.platform === "win32" ? process.env.SystemRoot : undefined,
    ports: { a: 17201, b: 17202, model: 17203, copy: 17204 },
  } as unknown as Run
  const homes = new Homes(run)
  const config = { interlink: { enabled: true }, providers: { fixture: { settings: { baseURL: "http://127.0.0.1:17203/a/v1" } } } }
  const a = await homes.create("FixtureA", 17201, config)
  // The stopped home's own contents: database and WAL, the enrollment reference, cache and project files.
  await writeFile(a.roots.database, Buffer.from([0, 1, 2, 3, 254, 255]))
  await writeFile(`${a.roots.database}-wal`, Buffer.from("FixtureWal"))
  await writeFile(a.reference, JSON.stringify({ vault: run.vault, homeRoot: a.roots.home }))
  await writeFile(path.join(a.roots.cache, "FixtureCache"), "FixtureCache")
  await writeFile(path.join(a.roots.project, "FixtureNote"), "FixtureNote")
  const rewrite = (value: unknown) => {
    const copy = JSON.parse(JSON.stringify(value))
    copy.providers.fixture.settings.baseURL = "http://127.0.0.1:17203/copy/v1"
    return copy
  }
  return { parent, run, homes, a, rewrite }
}

test("a copy is the stopped home byte for byte except its service config and model address", async () => {
  const { parent, run, homes, a, rewrite } = await fixture()
  try {
    // A stopped native process leaves an empty tmp/opencode folder behind; it is left out and recorded.
    await mkdir(path.join(a.roots.tmp, "opencode", "nested"), { recursive: true })
    const { home, record } = await homes.copy(a, "FixtureCopy", rewrite)
    expect(record.emptyFoldersLeftOut).toEqual([
      path.relative(a.roots.home, path.join(a.roots.tmp, "opencode")),
      path.relative(a.roots.home, path.join(a.roots.tmp, "opencode", "nested")),
    ])
    expect(await readdir(home.roots.tmp)).toEqual([])
    const copied = (relative: string) => readFile(path.join(home.roots.home, relative))
    for (const file of record.files) {
      expect(file.source).toBe(file.copy)
      expect(await copied(file.path)).toEqual(await readFile(path.join(a.roots.home, file.path)))
    }
    expect(record.files.map((file) => file.path).sort()).toEqual([
      path.relative(a.roots.home, path.join(a.roots.cache, "FixtureCache")),
      path.relative(a.roots.home, a.roots.database),
      path.relative(a.roots.home, `${a.roots.database}-wal`),
      path.relative(a.roots.home, a.reference),
      path.relative(a.roots.home, path.join(a.roots.project, "FixtureNote")),
    ].sort())
    const service = JSON.parse(await readFile(home.serviceConfig, "utf8"))
    expect(service).toEqual({ hostname: "127.0.0.1", port: 17204, password: home.password, env: { OPENCODE_DB: home.roots.database } })
    expect(home.password).not.toBe(a.password)
    expect(home.roots.database).not.toBe(a.roots.database)
    const config = JSON.parse(await readFile(home.configuration, "utf8"))
    expect(jsonChanges(JSON.parse(await readFile(a.configuration, "utf8")), config)).toEqual(["providers.fixture.settings.baseURL"])
    expect(record.rewritten.configuration.changed).toEqual(["providers.fixture.settings.baseURL"])
    // The copied enrollment reference still names the source's folders and the shared vault outside both homes.
    expect(JSON.parse((await copied(path.relative(a.roots.home, a.reference))).toString())).toEqual({ vault: run.vault, homeRoot: a.roots.home })
    expect(home.origin).toBe("http://127.0.0.1:17204")
    // A second copy, or a copy onto an existing folder, is refused.
    await expect(homes.copy(a, "FixtureCopy", rewrite)).rejects.toThrow()
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("a controller tearing down launches nothing: a helper begun after close() refuses before it spawns", async () => {
  const { parent, homes, a } = await fixture()
  try {
    // A helper launch this synthetic run cannot pass: before close() it fails on a later check, never this refusal.
    const launch = { argv: [process.execPath, path.join(parent, "never-run.ts")], entry: path.join(parent, "never-run.ts") }
    const before = await homes.helper(a, launch).then(() => "spawned", (error: Error) => error.message)
    expect(before).not.toBe("spawned")
    expect(before).not.toContain("tearing down")
    expect(await homes.close()).toEqual([])
    await expect(homes.helper(a, launch)).rejects.toThrow("Refused: this controller is tearing down; no new child")
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("a copy's rewritten documents: only the allowed paths change, and their recorded digests hold no password", async () => {
  const { parent, homes, a, rewrite } = await fixture()
  try {
    // A rewrite that also changes another field is refused before any copy record exists.
    const wider = (value: unknown) => ({ ...(rewrite(value) as object), extra: true })
    await expect(homes.copy(a, "FixtureWider", wider)).rejects.toThrow("beyond the labelled deviation")
    const secret = "FixtureModelSecret"
    const { home, record } = await homes.copy(a, "FixtureCopy", rewrite, [secret])
    expect(record.rewritten.serviceConfig.changed).toEqual(["env.OPENCODE_DB", "password", "port"])
    expect(record.rewritten.configuration.changed).toEqual(["providers.fixture.settings.baseURL"])
    for (const digest of [record.rewritten.serviceConfig.source, record.rewritten.serviceConfig.copy,
      record.rewritten.configuration.source, record.rewritten.configuration.copy]) expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(record.rewritten.configuration.source).not.toBe(record.rewritten.configuration.copy)
    const written = JSON.stringify(record)
    for (const password of [a.password, home.password]) expect(written.includes(password)).toBe(false)
    // The digest really redacts: changing only a named secret keeps it; changing a nonsecret allowed field does not.
    const doc = { hostname: "127.0.0.1", port: 17204, password: "FixtureSecretOne", env: { OPENCODE_DB: "FixtureDb" } }
    expect(redactedDigest(doc, ["FixtureSecretOne", "FixtureSecretTwo"]))
      .toBe(redactedDigest({ ...doc, password: "FixtureSecretTwo" }, ["FixtureSecretOne", "FixtureSecretTwo"]))
    expect(redactedDigest(doc, ["FixtureSecretOne"])).not.toBe(redactedDigest({ ...doc, port: 17205 }, ["FixtureSecretOne"]))
    // Unredacted, the two password-only variants differ: the equality above is the redaction, not a constant.
    expect(redactedDigest(doc, [])).not.toBe(redactedDigest({ ...doc, password: "FixtureSecretTwo" }, []))
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test("a copy's changed-environment update: native's stored wording, the source's project and the copy's own folders", () => {
  // Native's row from the first NH10 exposed diagnostic, its run folders replaced by these placeholders.
  const stored = [
    "The environment you are running in is now:",
    "<env>",
    "  Working directory: FixtureSourceProject",
    "  Workspace root folder: FixtureSourceProject",
    "  Is directory a git repo: no",
    `  Platform: ${process.platform}`,
    "  Working files: FixtureCopyWork is the default for your working files: run roots and their outputs and dependencies, notes, data copies and evidence. Project deliverables and worktrees keep their usual places. OpenCode does not age-clean this folder or back it up: save files you cannot regenerate to durable, backed-up storage.",
    `  Temporary files: ${path.join("FixtureCopyTmp", "opencode")} is for programs' own temporary files and files you delete in the same command; the operating system may remove its contents.`,
    "</env>",
  ].join("\n")
  const home = (roots: Record<string, string>) => ({ roots }) as unknown as Home
  const source = home({ project: "FixtureSourceProject", work: "FixtureSourceWork", tmp: "FixtureSourceTmp" })
  const copy = home({ project: "FixtureCopyProject", work: "FixtureCopyWork", tmp: "FixtureCopyTmp" })
  expect(copyEnvironment(source, copy)).toBe(stored)
  // The session's project is the source's, never the copy's; the folders are the copy's, never the source's.
  expect(copyEnvironment(copy, copy)).not.toBe(stored)
  expect(copyEnvironment(source, source)).not.toBe(stored)
})

test("a copy refuses a home that is not proved stopped, a busy tmp folder and a run with no copy port", async () => {
  const { parent, run, homes, a, rewrite } = await fixture()
  try {
    await writeFile(a.registration, "{}")
    await expect(homes.copy(a, "FixtureCopy", rewrite)).rejects.toThrow("not proved stopped")
    await rm(a.registration)
    // A file anywhere under tmp is state the copy would drop silently, so it refuses; native's own empty folder is not.
    await mkdir(path.join(a.roots.tmp, "opencode"))
    await writeFile(path.join(a.roots.tmp, "opencode", "FixtureLeftover"), "")
    await expect(homes.copy(a, "FixtureCopy", rewrite)).rejects.toThrow("tmp and work folders to hold no files")
    await rm(path.join(a.roots.tmp, "opencode"), { recursive: true })
    const without = new Homes({ ...run, ports: { a: 17201, b: 17202, model: 17203 } } as unknown as Run)
    const other = await without.create("FixtureB", 17202, { interlink: { enabled: true } })
    await expect(without.copy(other, "FixtureCopyB", rewrite)).rejects.toThrow("unassigned copy port")
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})
