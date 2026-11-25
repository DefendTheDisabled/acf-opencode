import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { InterlinkPeerStartup as startup } from "../src/interlink-peer-startup"

type Fixture = Awaited<ReturnType<typeof make>>

async function make(root: string) {
  const home = path.join(root, "Fixture-home")
  const state = path.join(home, "state", "opencode")
  await fs.mkdir(state, { recursive: true })
  const target = {
    home,
    state,
    vault: path.join(root, "Fixture-vault"),
    channel: "local",
    registrations: ["service-local.json"] as const,
  }
  const reference = (homeGrantID = "grant_000000") =>
    JSON.stringify(
      {
        format: 1,
        homeRoot: home,
        vault: target.vault,
        bindingID: "bnd_000000",
        serviceID: "srv_000000",
        homeGrantID,
        profileID: "hst_000000",
      },
      null,
      1,
    ) + "\n\n"
  const lookup = path.join(state, startup.lookupName)
  const quarantine = async () => (await fs.readdir(state)).filter((name) => name.includes(".quarantine-")).sort()
  const write = async () => fs.writeFile(lookup, reference(), { flag: "wx" })
  return { root, target, lookup, reference, quarantine, write }
}

function check(name: string, run: (fixture: Fixture) => Promise<void>) {
  test(name, async () => {
    const root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), "Fixture-peer-startup-"))
    try {
      await run(await make(root))
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
}

check("N-T-REFERENCE: ENOENT alone is ordinary absence", async ({ target, lookup, reference }) => {
  expect(await startup.observe(target)).toEqual({ type: "absent" })
  await fs.mkdir(lookup)
  expect(await startup.observe(target)).toEqual({ type: "unavailable" })
  await fs.rmdir(lookup)
  await fs.writeFile(lookup, "{")
  expect(await startup.observe(target)).toEqual({ type: "unavailable" })
  await fs.writeFile(lookup, "0".repeat(128 * 1024 + 1))
  expect(await startup.observe(target)).toEqual({ type: "unavailable" })
  await fs.writeFile(lookup, reference())
  expect(await startup.observe(target)).toEqual({ type: "reference", reference: JSON.parse(reference()) })
})

check(
  "N-T-STARTUP-RECOVERY: refusal without attestation or on registration, without reading its fixture credential",
  async (f) => {
    await f.write()
    await expect(startup.recover("disable-startup", f.target, false)).rejects.toThrow("no restart is in progress")
    const registration = path.join(f.target.state, f.target.registrations[0])
    const fixtureSecret = "Fixture-credential-000000"
    await fs.writeFile(
      registration,
      JSON.stringify({ pid: process.pid, password: fixtureSecret, url: "http://127.0.0.1:1" }),
    )
    const api = await instrument(f.root)
    api.cuts.open = (filename: string) => {
      if (filename === registration) throw new Error(fixtureSecret)
    }
    const failure = await api.sut.recover("disable-startup", f.target, true).catch((error: Error) => error.message)
    expect(failure).toContain(f.target.registrations[0])
    expect(failure).not.toContain(fixtureSecret)
    expect(api.opens).not.toContain(registration)
    expect(await f.quarantine()).toEqual([])
    expect(await fs.readFile(f.lookup, "utf8")).toBe(f.reference())
  },
)

check("N-T-STARTUP-RECOVERY: round trip retains exact bytes, first time, and both captures", async (f) => {
  await f.write()
  const original = f.reference()
  const marker = (await startup.recover("disable-startup", f.target, true))!
  const saved = path.join(f.target.state, marker.reference.basename)
  expect(await fs.readFile(saved, "utf8")).toBe(original)
  expect(marker.reference.sha256).toBe(createHash("sha256").update(original).digest("hex"))
  expect(marker.disabledAt).toBeGreaterThan(0)
  expect(await startup.recover("disable-startup", f.target, true)).toEqual(marker)
  expect(await f.quarantine()).toEqual([marker.reference.basename])
  expect(await startup.observe(f.target)).toEqual({ type: "disabled", marker })
  // N1: the start reads no home variable; a marker is this home's when this state folder lies beneath its recorded
  // home. A copy beside the original is not shown. A copy nested inside it is: a named residual (links off either way).
  const beside = path.join(f.root, "Fixture-other", "state")
  await fs.mkdir(beside, { recursive: true })
  await fs.copyFile(f.lookup, path.join(beside, startup.lookupName))
  expect(await startup.observe({ ...f.target, state: beside })).toEqual({ type: "unavailable" })
  const nested = path.join(f.target.home, "Fixture-copy", "state")
  await fs.mkdir(nested, { recursive: true })
  await fs.copyFile(f.lookup, path.join(nested, startup.lookupName))
  expect(await startup.observe({ ...f.target, state: nested })).toEqual({ type: "disabled", marker })
  await fs.rm(path.join(f.target.home, "Fixture-copy"), { recursive: true })
  expect(await startup.observe({ ...f.target, channel: "Fixture" })).toEqual({ type: "unavailable" })
  await expect(startup.recover("enable-startup", { ...f.target, channel: "Fixture" }, true)).rejects.toThrow("target")
  await startup.recover("enable-startup", f.target, true)
  expect(await fs.readFile(f.lookup, "utf8")).toBe(original)
  expect(await fs.readFile(saved, "utf8")).toBe(original)
  const all = await Promise.all(
    (await f.quarantine()).map((name) => fs.readFile(path.join(f.target.state, name), "utf8")),
  )
  expect(all.sort()).toEqual([original, JSON.stringify(marker) + "\n"].sort())
})

check("N-T-STARTUP-RECOVERY: reject traversal and bad hash without touching the lookup or original", async (f) => {
  await f.write()
  const marker = (await startup.recover("disable-startup", f.target, true))!
  const names = await f.quarantine()
  const badMarker = JSON.stringify({ ...marker, reference: { ...marker.reference, basename: "../Fixture" } })
  await fs.writeFile(f.lookup, badMarker)
  expect(await startup.observe(f.target)).toEqual({ type: "unavailable" })
  await expect(startup.recover("enable-startup", f.target, true)).rejects.toThrow("could not be verified")
  expect(await fs.readFile(f.lookup, "utf8")).toBe(badMarker)
  const wrongHash = JSON.stringify({ ...marker, reference: { ...marker.reference, sha256: "0".repeat(64) } })
  await fs.writeFile(f.lookup, wrongHash)
  await expect(startup.recover("enable-startup", f.target, true)).rejects.toThrow("does not match")
  expect(await fs.readFile(f.lookup, "utf8")).toBe(wrongHash)
  expect(await f.quarantine()).toEqual(names)
})

check("N-T-STARTUP-RECOVERY: exact reader sees original, absence after capture, then whole marker", async (f) => {
  await f.write()
  const { sut, cuts } = await instrument(f.root)
  const seen: startup.Observation[] = []
  cuts.beforeRename = async () => {
    seen.push(await startup.observe(f.target))
  }
  cuts.afterRename = async () => {
    seen.push(await startup.observe(f.target))
  }
  const marker = (await sut.recover("disable-startup", f.target, true))!
  seen.push(await startup.observe(f.target))
  expect(seen).toEqual([
    { type: "reference", reference: JSON.parse(f.reference()) },
    { type: "absent" },
    { type: "disabled", marker },
  ])
})

check("N-T-STARTUP-RECOVERY: exclusive placement never replaces a fresh enrollment", async (f) => {
  await f.write()
  const { sut, cuts } = await instrument(f.root)
  const r2 = f.reference("grant_000001")
  cuts.afterRename = async (from) => {
    if (from === f.lookup) await fs.writeFile(f.lookup, r2, { flag: "wx" })
  }
  await expect(sut.recover("disable-startup", f.target, true)).rejects.toThrow("filled concurrently")
  expect(await fs.readFile(f.lookup, "utf8")).toBe(r2)
  const [saved] = await f.quarantine()
  expect(await fs.readFile(path.join(f.target.state, saved), "utf8")).toBe(f.reference())
})

check("N-T-STARTUP-RECOVERY: enable refuses and exclusively restores a changed pre-capture lookup", async (f) => {
  await f.write()
  const marker = (await startup.recover("disable-startup", f.target, true))!
  const { sut, cuts } = await instrument(f.root)
  const r2 = f.reference("grant_000001")
  const staged = path.join(f.target.state, "Fixture-next.json")
  await fs.writeFile(staged, r2, { flag: "wx" })
  cuts.beforeRename = async (file) => {
    if (file === f.lookup) await fs.rename(staged, file)
  }
  await expect(sut.recover("enable-startup", f.target, true)).rejects.toThrow("marker changed before capture")
  expect(await fs.readFile(f.lookup, "utf8")).toBe(r2)
  expect(await fs.readFile(path.join(f.target.state, marker.reference.basename), "utf8")).toBe(f.reference())
  expect(await f.quarantine()).toHaveLength(2)
})

check("N-T-STARTUP-RECOVERY: hash the reference captured, not a preflight copy", async (f) => {
  await f.write()
  const { sut, cuts } = await instrument(f.root)
  const staged = path.join(f.target.state, "Fixture-next.json")
  const r2 = f.reference("grant_000001")
  await fs.writeFile(staged, r2, { flag: "wx" })
  cuts.beforeRename = async (file) => {
    if (file === f.lookup) await fs.rename(staged, file)
  }
  const marker = (await sut.recover("disable-startup", f.target, true))!
  expect(marker.reference.sha256).toBe(createHash("sha256").update(r2).digest("hex"))
  await startup.recover("enable-startup", f.target, true)
  expect(await fs.readFile(f.lookup, "utf8")).toBe(r2)
})

check("N-T-STARTUP-RECOVERY: a denied capture preserves the old name (real non-delete sharing on NTFS)", async (f) => {
  await f.write()
  if (process.platform !== "win32") {
    const { sut, cuts } = await instrument(f.root)
    cuts.beforeRename = () => {
      throw Object.assign(new Error("Fixture"), { code: "EPERM" })
    }
    await expect(sut.recover("disable-startup", f.target, true)).rejects.toThrow("Could not capture")
  } else {
    const { dlopen } = await import("bun:ffi")
    const kernel = dlopen("kernel32.dll", {
      CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
      CloseHandle: { args: ["u64"], returns: "i32" },
    })
    try {
      const handle = kernel.symbols.CreateFileW(Buffer.from(f.lookup + "\0", "utf16le"), 0x80000000, 3, null, 3, 0, 0n)
      expect(handle).not.toBe(0xffffffffffffffffn)
      try {
        await expect(startup.recover("disable-startup", f.target, true)).rejects.toThrow("Could not capture")
      } finally {
        kernel.symbols.CloseHandle(handle)
      }
    } finally {
      kernel.close()
    }
  }
  expect(await fs.readFile(f.lookup, "utf8")).toBe(f.reference())
  expect(await f.quarantine()).toEqual([])
  expect(await startup.recover("disable-startup", f.target, true)).toBeDefined()
})

check("N-T-STARTUP-RECOVERY: placement failure restores the old file without consuming its capture", async (f) => {
  await f.write()
  const { sut, cuts } = await instrument(f.root)
  cuts.beforeLink = (from) => {
    if (from.includes(".stage-")) throw Object.assign(new Error("Fixture"), { code: "EPERM" })
  }
  await expect(sut.recover("disable-startup", f.target, true)).rejects.toThrow("captured file was restored")
  expect(await startup.observe(f.target)).toEqual({ type: "reference", reference: JSON.parse(f.reference()) })
  const [saved] = await f.quarantine()
  expect(await fs.readFile(path.join(f.target.state, saved), "utf8")).toBe(f.reference())
})

check("N-T-REFERENCE: a transient read refusal retries but persistent Busy is never absence", async (f) => {
  await f.write()
  const { sut, cuts } = await instrument(f.root)
  let calls = 0
  cuts.open = () => {
    if (++calls <= 2) throw Object.assign(new Error("Fixture"), { code: "EPERM" })
  }
  expect((await sut.observe(f.target)).type).toBe("reference")
  expect(calls).toBe(3)
  calls = 0
  cuts.open = () => {
    calls++
    throw Object.assign(new Error("Fixture"), { code: "EBUSY" })
  }
  expect(await sut.observe(f.target)).toEqual({ type: "unavailable" })
  expect(calls).toBe(21)
})

// Call through to the real FS with ordered cuts in a separate copy of the source, not product constructor ports.
async function instrument(root: string) {
  const source = await fs.readFile(new URL("../src/interlink-peer-startup.ts", import.meta.url), "utf8")
  const script = path.join(root, "interlink-peer-startup.ts")
  const fsFile = path.join(root, "fixture-fs.ts")
  await fs.writeFile(script, source.replace('from "node:fs/promises"', 'from "./fixture-fs.ts"'))
  await fs.writeFile(
    fsFile,
    `
    export * from "node:fs/promises"
    import * as fs from "node:fs/promises"
    export const cuts = {}, opens = []
    export async function open(...args) { opens.push(args[0]); await cuts.open?.(...args); return fs.open(...args) }
    export async function rename(...args) { await cuts.beforeRename?.(...args); await fs.rename(...args); await cuts.afterRename?.(...args) }
    export async function link(...args) { await cuts.beforeLink?.(...args); return fs.link(...args) }
  `,
  )
  const controls = (await import(pathToFileURL(fsFile).href)) as {
    readonly opens: string[]
    readonly cuts: Partial<
      Record<"open" | "beforeRename" | "afterRename" | "beforeLink", (from: string, to: string) => void | Promise<void>>
    >
  }
  const sut = (await import(pathToFileURL(script).href)) as typeof startup
  return { sut, ...controls }
}
