// CP-ocp-115: Homes joins every stopped-home helper it starts. Real owned subprocesses of a synthetic run: a plain Bun
// script that sleeps, prints its start and end and exits with the code it is given. No service, home or vault is used.
import { expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Homes, type Launch, type Owned } from "./home"
import { canonical, type Run } from "./manifest"

const bound = 60_000

/** A loopback port free a moment ago, so close()'s port release check meets nothing of another test's. */
function freePort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) })
  const port = server.port!
  server.stop(true)
  return port
}

async function fixture() {
  const parent = await canonical(await mkdtemp(path.join(os.tmpdir(), "cp115-join-")), "folder")
  const root = path.join(parent, "FixtureRun")
  const build = path.join(parent, "FixtureBuild")
  const script = path.join(build, "packages", "cli", "script", "FixtureSleep.ts")
  await mkdir(path.join(root, "private"), { recursive: true })
  await mkdir(path.dirname(script), { recursive: true })
  await writeFile(script, [
    "console.log(`start ${Date.now()}`)",
    "await Bun.sleep(Number(process.argv[2]))",
    "console.log(`end ${Date.now()}`)",
    "process.exitCode = Number(process.argv[3])",
  ].join("\n"))
  const run = {
    root, build, bun: process.execPath,
    privateDir: path.join(root, "private"),
    vault: path.join(root, "Vault"),
    channel: "local",
    id: "FixtureRunID",
    path: [path.dirname(process.execPath)],
    systemRoot: process.platform === "win32" ? process.env.SystemRoot : undefined,
    ports: { a: freePort(), b: freePort(), model: 0 },
  } as unknown as Run
  const homes = new Homes(run)
  const a = await homes.create("FixtureA", run.ports.a, {})
  const b = await homes.create("FixtureB", run.ports.b, {})
  const launch = (ms: number, code: number, begin?: Launch["begin"]): Launch =>
    ({ argv: [process.execPath, script, String(ms), String(code)], entry: script, ...(begin ? { begin } : {}) })
  return { parent, homes, a, b, launch }
}

/** A `begin` that parks after the child's birth until released, then delivers through `admit` like a plan would. */
function parked() {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const state: { child?: Owned; delivered: boolean; refused?: string } = { delivered: false }
  const begin: Launch["begin"] = async (child, admit) => {
    state.child = child
    await gate
    try {
      admit()
      state.delivered = true
    } catch (error) {
      state.refused = (error as Error).message
      throw error
    }
  }
  const entered = async () => {
    for (let tries = 0; !state.child; tries++) {
      if (tries > 600) throw new Error("The parked child never reached its pre-effect hook")
      await Bun.sleep(50)
    }
  }
  return { begin, release, state, entered }
}

const window = (stdout: string) => {
  const at = (word: string) => Number(new RegExp(`^${word} (\\d+)$`, "m").exec(stdout)?.[1])
  return { start: at("start"), end: at("end") }
}

test("parallel helpers still run together, each joined, each reporting what witnessed its birth and exit", async () => {
  const { parent, homes, a, launch } = await fixture()
  try {
    const results = await homes.helpers(a, [launch(3_000, 0), launch(3_000, 3)])
    expect(results.map((result) => result.code)).toEqual([0, 3])
    const [left, right] = results.map((result) => window(result.stdout))
    // They overlapped: each started before the other ended.
    expect(left!.start < right!.end && right!.start < left!.end).toBe(true)
    for (const result of results) {
      expect(result.witness.exit).toBe("retained subprocess handle")
      expect(["witnessed", "unavailable", "mismatch"]).toContain(result.witness.birth)
    }
    expect(await homes.close()).toEqual([])
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, bound)

test("one sibling's failure is reported only after the other's admission and exit are joined", async () => {
  const { parent, homes, a, launch } = await fixture()
  try {
    const other = parked()
    let failing: Owned | undefined
    const failed = launch(3_000, 0, async (child) => {
      failing = child
      throw new Error("FixtureSiblingFailure")
    })
    const settled = homes.helpers(a, [failed, launch(3_000, 0, other.begin)]).then(() => "resolved", (error: Error) => error.message)
    await other.entered()
    // The sibling failed; the other is parked between its birth and its plan, so the call has not returned.
    expect(await Promise.race([settled, Bun.sleep(500).then(() => "pending")])).toBe("pending")
    other.release()
    expect(await settled).toBe("FixtureSiblingFailure")
    expect(other.state.delivered).toBe(true)
    // Both children were joined before the failure surfaced: neither outlives the call.
    for (const child of [failing!, other.state.child!]) expect(child.process.exitCode).not.toBeNull()
    expect(await homes.close()).toEqual([])
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, bound)

test("a database's second name stays while any child lives: B looks stopped, but a helper in A's environment may use it", async () => {
  const { parent, homes, a, b, launch } = await fixture()
  try {
    await writeFile(b.roots.database, "FixtureDatabase")
    const second = await homes.nameDatabase(b)
    const other = parked()
    const settled = homes.helpers(a, [launch(1_000, 0, other.begin)]).then(() => "resolved", (error: Error) => error.message)
    await other.entered()
    await expect(homes.unnameDatabase(b)).rejects.toThrow("still alive")
    expect((await lstat(second)).nlink).toBe(2)
    other.release()
    expect(await settled).toBe("resolved")
    expect(await homes.unnameDatabase(b)).toBe(b.roots.database)
    expect((await lstat(b.roots.database)).nlink).toBe(1)
    expect(await homes.close()).toEqual([])
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, bound)

test("teardown that begins while a child is parked before its plan delivers nothing to it", async () => {
  const { parent, homes, a, launch } = await fixture()
  try {
    const other = parked()
    const settled = homes.helpers(a, [launch(20_000, 0, other.begin)]).then(() => "resolved", (error: Error) => error.message)
    await other.entered()
    // close() stops the parked child (an owned, birth-witnessed creation); its stop is reported, not hidden.
    const unresolved = await homes.close()
    expect(unresolved.length).toBe(1)
    expect(unresolved[0]!.exited).toBe(true)
    other.release()
    expect(await settled).toContain("tearing down; no plan is delivered")
    expect(other.state.delivered).toBe(false)
    expect(other.state.refused).toContain("tearing down")
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}, bound)
