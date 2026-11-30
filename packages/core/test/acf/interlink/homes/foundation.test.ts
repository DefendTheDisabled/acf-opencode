import { describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { link, mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { type Birth, sameBirth } from "../../../../../cli/test/fixture/owned-process"
import { launchMetadata } from "./assert"
import { crashRegistrationDisposition, matchesRegistration } from "./home"
import {
  absolute,
  beneath,
  canonical,
  checkIsolation,
  checkOwner,
  excludedRoots,
  homeEnv,
  homeRoots,
  parseInput,
  preKPin,
  writeNew,
} from "./manifest"
import { CaseInconclusive, containsOwnedCredential, digest, hasNamedFailure, publish, type Receipt, score } from "./report"

test("a named wall-clock invalidation does not manufacture an unresolved teardown", () => {
  const stopped = new CaseInconclusive("Fixture clock stepped")
  const invalid: Receipt = { id: "FixtureTimed", lane: "instrumented", result: "invalidated", observation: stopped.message, invalidation: stopped.message }
  expect(hasNamedFailure([invalid], stopped)).toBe(true)
  expect(hasNamedFailure([invalid], new Error(stopped.message))).toBe(false)
  expect(hasNamedFailure([invalid], new CaseInconclusive("Fixture cut missing"))).toBe(false)
})

const root = process.platform === "win32" ? "C:\\Fixture" : "/Fixture"
const pathOf = (...parts: string[]) => path.join(root, ...parts)
const pin = "1".repeat(40)
const runtime = "2".repeat(64)
const start = { pin, tree: "3".repeat(40), runtime, clean: true }
const input = {
  parent: pathOf("Scratch"),
  run: "Fixture-Test",
  owner: { session: "FixtureOwner", project: "FixtureProject" },
  build: pathOf("Source"),
  channel: "Fixture",
  pin,
  bun: pathOf("Runtime", "bun"),
  bunSha256: runtime,
  git: pathOf("Runtime", "git"),
  excluded: [pathOf("Excluded")],
  systemRoot: pathOf("System"),
  path: [pathOf("System", "bin")],
  ports: { a: 17120, b: 17121, model: 17122 },
}

test("crash registration retirement distinguishes exact, missing and retained current records", () => {
  const bound = { pid: 1234, id: "FixtureService", url: "http://127.0.0.1:17120", password: "Synthetic", epoch: 1 }
  expect(crashRegistrationDisposition({ ...bound }, bound)).toBe("removed")
  expect(crashRegistrationDisposition(undefined, bound)).toBe("already-absent")
  for (const change of [{ id: "FixtureOther" }, { pid: 1235 }, { password: "Differing" }, { epoch: 2 }])
    expect(() => crashRegistrationDisposition({ ...bound, ...change }, bound)).toThrow("retained")
})

describe("explicit bindings", () => {
  test("Windows requires a native absolute non-device path and an unambiguous leaf", () => {
    expect(absolute("C:/Fixture/Home", "win32")).toBe("C:\\Fixture\\Home")
    for (const name of [
      "./Fixture",
      "C:Fixture",
      "\\Fixture",
      "\\\\Fixture\\Home",
      "\\\\?\\C:\\Fixture",
      "C:/Fixture/..",
      "C:/Fixture/ home ",
      "C:/Fixture:stream",
    ])
      expect(() => absolute(name, "win32")).toThrow()
  })

  test("component containment, Windows comparison and POSIX case are distinct", () => {
    expect(beneath("C:/Fixture", "c:/fixture/Home", "win32")).toBe(true)
    expect(beneath("C:/Fixture", "C:/FixtureCopy/Home", "win32")).toBe(false)
    expect(beneath("C:/Fixture", "E:/Fixture/Home", "win32")).toBe(false)
    expect(beneath("C:/Fixture", "C:/Fixture", "win32")).toBe(false)
    expect(beneath("/Fixture", "/Fixture/Home", "linux")).toBe(true)
    expect(beneath("/Fixture", "/fixture/Home", "linux")).toBe(false)
    expect(() => beneath("/Fixture", "/Fixture/../Other", "linux")).toThrow()
  })

  test("parse requires explicit roots, pins, owner and non-colliding ports", () => {
    expect(parseInput(input).ports).toEqual(input.ports)
    for (const broken of [
      { parent: "Fixture" },
      { excluded: [] },
      { build: undefined },
      { bun: undefined },
      { git: "git" },
      { owner: { session: "", project: "Fixture" } },
      { run: "../Fixture" },
      { channel: "../Fixture" },
      { bunSha256: "Example" },
      { pin: "1".repeat(12) },
      { ports: { ...input.ports, b: input.ports.a } },
      { ports: { ...input.ports, model: 0 } },
      { ports: { ...input.ports, a: 65536 } },
    ])
      expect(() => parseInput({ ...input, ...broken })).toThrow()
    expect(() => checkOwner(input.owner, input.owner)).not.toThrow()
    expect(() => checkOwner({ ...input.owner, session: "OtherFixture" }, input.owner)).toThrow("another owner")
  })

  test("a copy port is an optional fourth distinct loopback port, and no other port role exists", () => {
    const ports = { ...input.ports, copy: 17123 }
    expect(parseInput({ ...input, ports }).ports).toEqual(ports)
    expect(parseInput(input).ports.copy).toBeUndefined()
    for (const broken of [{ ...ports, copy: input.ports.a }, { ...ports, copy: input.ports.model }, { ...ports, copy: 80 }, { ...input.ports, other: 17124 }])
      expect(() => parseInput({ ...input, ports: broken })).toThrow()
  })

  test("a pre-K source is K's one named commit, with exactly its build and pin", () => {
    const prek = { build: pathOf("FixturePreK"), pin: preKPin }
    expect(parseInput({ ...input, prek }).prek).toEqual(prek)
    expect(parseInput(input).prek).toBeUndefined()
    for (const broken of [{ ...prek, pin: "1".repeat(40) }, { ...prek, build: "FixturePreK" }, { ...prek, extra: true }, { build: prek.build }])
      expect(() => parseInput({ ...input, prek: broken })).toThrow()
  })

  test("supplied exclusions cannot omit a selected home from the ambient root floor", () => {
    const env = { XDG_STATE_HOME: pathOf("OtherState"), OPENCODE_DB: pathOf("OtherData", "Example.db"), HOME: root }
    const roots = excludedRoots([pathOf("Excluded")], env)
    expect(roots).toEqual([pathOf("Excluded"), pathOf("OtherState"), pathOf("OtherData")])
    expect(() => checkIsolation([pathOf("OtherState", "Fixture")], roots)).toThrow("overlap excluded roots")
    expect(() => checkIsolation([env.OPENCODE_DB], roots)).toThrow("overlap excluded roots")
    expect(() => checkIsolation([input.parent], roots)).not.toThrow()
  })

  test("fresh resolved homes have independent roots and an allowlisted environment", () => {
    const a = homeRoots(input.parent, "FixtureA")
    const b = homeRoots(input.parent, "FixtureB")
    expect(Object.values(a).every((item) => beneath(input.parent, item))).toBe(true)
    expect(Object.values(b).every((item) => !beneath(a.home, item))).toBe(true)
    expect(() => homeRoots(input.parent, "../Other")).toThrow()
    const canary = "OPENCODE_FIXTURE_AMBIENT_ONLY"
    const previous = process.env[canary]
    process.env[canary] = "Example"
    const env = (() => {
      try {
        return homeEnv({ ...parseInput(input), id: "FixtureRun" }, a)
      } finally {
        if (previous === undefined) delete process.env[canary]
        else process.env[canary] = previous
      }
    })()
    expect(env).toMatchObject({
      OPENCODE_TEST_HOME: a.home,
      OPENCODE_CONFIG_DIR: a.config,
      OPENCODE_DB: a.database,
      OPENCODE_WORK_DIR: a.work,
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      XDG_STATE_HOME: path.dirname(a.state),
      XDG_DATA_HOME: path.dirname(a.data),
      XDG_CONFIG_HOME: path.dirname(a.config),
      TEMP: a.tmp,
    })
    expect(Object.keys(env)).not.toContain("OPENCODE_CONFIG_CONTENT")
    expect(Object.keys(env)).not.toContain("OPENAI_API_KEY")
    expect(Object.keys(env)).not.toContain("ISC_CLI")
    expect(Object.keys(env)).not.toContain("WSLENV")
    expect(Object.keys(env)).not.toContain(canary)
    expect(Object.keys(env).sort()).toEqual(
      [
        ...(process.platform === "win32" ? ["SystemRoot", "WINDIR"] : []),
        "PATH",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "ProgramData",
        "ALLUSERSPROFILE",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
        "XDG_CACHE_HOME",
        "XDG_RUNTIME_DIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "OPENCODE_SYSTEM_TMPDIR",
        "OPENCODE_TEST_TMPDIR",
        "OPENCODE_TEST_HOME",
        "OPENCODE_CONFIG_DIR",
        "OPENCODE_DB",
        "OPENCODE_WORK_DIR",
        "OPENCODE_CONFIG_PROJECT_DISABLE",
        "OPENCODE_DISABLE_CLAUDE_CODE",
        "OPENCODE_DISABLE_FILEWATCHER",
        "OPENCODE_DISABLE_FFF",
        "OPENCODE_DISABLE_MODELS_FETCH",
        "OPENCODE_DISABLE_AUTOUPDATE",
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "BUN_INSTALL_CACHE_DIR",
        "OPENCODE_FIXTURE_RUN",
      ].sort(),
    )
  })

  test("fixture marker and driver are not exposed by managed startup entrypoints", async () => {
    const packages = path.resolve(import.meta.dir, "../../../../..")
    const fixtureOnly = /OPENCODE_FIXTURE_RUN|interlink-homes-child/
    expect(await Bun.file(path.join(import.meta.dir, "manifest.ts")).text()).toMatch(fixtureOnly)
    for (const file of ["cli/src/index.ts", "cli/src/server-process.ts", "server/src/process.ts"])
      expect(await Bun.file(path.join(packages, file)).text()).not.toMatch(fixtureOnly)
  })

  test("canonical resolution separates deduplicated tools from linked fixture files", async () => {
    const dir = await mkdtemp(path.join(await canonical(os.tmpdir(), "folder"), "Fixture-"))
    try {
      const original = path.join(dir, "FixtureExecutable")
      const second = path.join(dir, "FixtureSecondLink")
      await writeFile(original, "Fixture tool bytes", { flag: "wx" })
      await link(original, second)
      expect(await canonical(second, "executable")).toBe(second)
      await expect(canonical(second, "file")).rejects.toThrow("one link")
      const alias = path.join(dir, "FixtureAlias")
      await symlink(dir, alias, "junction")
      await expect(canonical(path.join(alias, path.basename(second)), "executable")).rejects.toThrow("Linked path")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("canonical resolution refuses a junction/symlink and an unfamiliar marker cannot be overwritten", async () => {
    const dir = await mkdtemp(path.join(await canonical(os.tmpdir(), "folder"), "Fixture-"))
    try {
      const owned = path.join(dir, "Owned")
      const alias = path.join(dir, "Alias")
      await mkdir(owned)
      await symlink(owned, alias, "junction")
      const marker = path.join(owned, "owner.json")
      await writeNew(marker, input.owner)
      expect(await canonical(owned, "folder")).toBe(owned)
      await expect(canonical(alias, "folder")).rejects.toThrow("Linked path")
      await expect(canonical(path.join(alias, "owner.json"), "file")).rejects.toThrow("Linked path")
      await expect(writeNew(marker, { session: "OtherFixture" })).rejects.toThrow()
      expect(await Bun.file(marker).json()).toEqual(input.owner)
    } finally {
      // Remove only the alias itself, then the temp fixture created by this test.
      const alias = path.join(dir, "Alias")
      await rm(alias, { force: true })
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("process checks — pure predicates", () => {
  const child: Birth = { pid: 1234, parent: 1233, born: "FixtureBirth", command: ["FixtureRuntime", "FixtureEntry"] }

  test("only the exact created process matches; same-name/recycled PID doesn't", () => {
    expect(sameBirth(child, { ...child, privateBytes: 987 })).toBe(true)
    expect(sameBirth(child, { ...child, born: "ReusedBirth" })).toBe(false)
    expect(sameBirth(child, { ...child, pid: 1235 })).toBe(false)
    expect(sameBirth(child, { ...child, parent: 1232 })).toBe(false)
    expect(sameBirth(child, { ...child, command: [...child.command, "OtherFixture"] })).toBe(false)
    expect(sameBirth(child, undefined)).toBe(false)
  })

  test("no recognition by port, PID or password alone", () => {
    const url = "http://127.0.0.1:17120"
    const password = "FixturePassword-Example"
    const record = { id: "FixtureId", pid: child.pid, url, password }
    expect(matchesRegistration(record, child.pid, url, password)).toBe(true)
    for (const other of [
      { ...record, pid: 2345 },
      { ...record, id: "" },
      { ...record, url: "http://localhost:17120" },
      { ...record, url: `${url}/` },
      { ...record, password: "OtherFixture" },
      [],
      undefined,
    ])
      expect(matchesRegistration(other, child.pid, url, password)).toBe(false)
  })
})

describe("qualification scoring and export", () => {
  const a = { id: "Fixture-First", lane: "ordinary" } as const
  const b = { id: "Fixture-Later", lane: "instrumented", missing: "Fixture not available" } as const
  const pass = { ...a, result: "passed", observation: "Exact receipt", control: "Observed opposite" } as const
  const stable = { start, end: start, unresolved: 0 }
  const scoreBoth = (rows: readonly Receipt[]) => score([a, b], rows, stable)

  test("missing, explicit unsupported, failed and invalidated never become passed from exit zero", () => {
    expect(scoreBoth([pass])).toMatchObject({
      complete: false,
      result: [pass, { result: "not-run", observation: b.missing }],
    })
    for (const result of ["unsupported", "failed", "invalidated"] as const)
      expect(scoreBoth([pass, { ...b, result, observation: "Fixture", facts: { exit: 0 } }])).toMatchObject({
        complete: false,
        result: [pass, { result }],
      })
    expect(score([a], [pass], stable).complete).toBe(true)
  })

  test("wrong lanes, duplicate cases and unsupported passing claims are rejected", () => {
    for (const invalid of [
      [pass, pass],
      [{ ...pass, lane: "controller" as const }],
      [{ ...pass, id: "WrongCase" }],
      [{ ...pass, control: "" }],
    ])
      expect(() => scoreBoth(invalid)).toThrow()
    expect(() => score([a, a], [], stable)).toThrow("distinct")
  })

  test("every fingerprint drift and unfinished cleanup invalidates an observed pass", () => {
    for (const end of [
      undefined,
      { ...start, pin: "Example" },
      { ...start, tree: "Example" },
      { ...start, runtime: "Example" },
      { ...start, clean: false },
    ])
      expect(score([a], [pass], { ...stable, end })).toMatchObject({
        stable: false,
        complete: false,
        result: [{ result: "invalidated" }],
      })
    expect(score([a], [pass], { ...stable, unresolved: 1 })).toMatchObject({
      stable: true,
      complete: false,
      result: [{ result: "invalidated" }],
    })
  })

  test("a downgrade run's pass needs its pre-K checkout clean and unchanged too, beside a stable build under test", () => {
    const old = { ...start, pin: preKPin, tree: "FixturePreKTree" }
    expect(score([a], [pass], { ...stable, prek: { pin: preKPin, start: old, end: old } })).toMatchObject({
      stable: true, complete: true, result: [{ result: "passed" }],
    })
    for (const end of [undefined, { ...old, clean: false }, { ...old, pin: "1".repeat(40) }, { ...old, tree: "Example" }, { ...old, runtime: "Example" }])
      expect(score([a], [pass], { ...stable, prek: { pin: preKPin, start: old, end } })).toMatchObject({
        stable: false, complete: false, result: [{ result: "invalidated" }],
      })
    // A pre-K start that is not K's named commit is never a stable pair either.
    const other = { ...old, pin: "2".repeat(40) }
    expect(score([a], [pass], { ...stable, prek: { pin: preKPin, start: other, end: other } }).stable).toBe(false)
  })

  test("an instrumented qualification label does not turn a missing ordinary lane into a pass", () => {
    const fixture = { ...a, qualification: "Fixture instrumented" }
    const missing = { ...b, lane: "ordinary" as const, qualification: "Fixture ordinary", missing: "MISSING" }
    expect(score([fixture, missing], [pass], stable)).toMatchObject({
      complete: false,
      result: [
        { qualification: "Fixture instrumented", result: "passed" },
        { qualification: "Fixture ordinary", result: "not-run", observation: "MISSING" },
      ],
    })
  })

  test("a remote launch uses actual tool metadata, not a lookalike local or separately accepted task", () => {
    const expected = { id: "FixtureTask", peer_service: "FixturePeer" }
    const metadata = { kind: "task", id: expected.id, task: expected.id, service: expected.peer_service, delivery: "owed" }
    expect(launchMetadata(metadata, expected)).toEqual(metadata)
    for (const invalid of [
      undefined,
      { ...metadata, recipient: "FixtureLocal" },
      { ...metadata, task: "FixtureUnrelated" },
      { ...metadata, service: "FixtureOtherPeer" },
    ])
      expect(() => launchMetadata(invalid, expected)).toThrow()
  })

  test("planted raw, quoted, encoded and DER secrets hit; the corresponding public key does not", () => {
    const secret = 'Fixture API string "with" \\escaping'
    const pair = generateKeyPairSync("ed25519")
    const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" })
    const der = pair.privateKey.export({ type: "pkcs8", format: "der" })
    const spki = pair.publicKey.export({ type: "spki", format: "der" })
    const credentials = [
      { kind: "text", bytes: secret },
      { kind: "private-key", bytes: der },
    ] as const
    const privateJwk = pair.privateKey.export({ format: "jwk" })
    const publicJwk = pair.publicKey.export({ format: "jwk" })
    const scan = (bytes: Buffer | string) => containsOwnedCredential(Buffer.from(bytes), credentials)
    for (const payload of [
      secret,
      JSON.stringify({ secret }),
      Buffer.from(`opencode:${secret}`).toString("base64"),
      Buffer.from(secret).toString("hex").toUpperCase(),
      pem,
      JSON.stringify({ pem }),
      der,
      der.toString("base64url"),
      der.toString("hex"),
      Buffer.from(privateJwk.d!, "base64url"),
      privateJwk.d!,
    ])
      expect(scan(payload)).toBe(true)
    for (const payload of [
      spki,
      spki.toString("base64"),
      pair.publicKey.export({ type: "spki", format: "pem" }),
      digest(secret),
      publicJwk.x!,
      "Fixture API string",
    ])
      expect(scan(payload)).toBe(false)
    expect(() =>
      containsOwnedCredential(Buffer.from(pem), [{ kind: "private-key", bytes: "Not a real private key" }]),
    ).toThrow()
  })

  test("no public file emitted when any candidate leaks; allow a clean companion with exact readback hash", async () => {
    const dir = await mkdtemp(path.join(await canonical(os.tmpdir(), "folder"), "Fixture-"))
    try {
      const results = path.join(dir, "results")
      await mkdir(results)
      const run = { root: dir, results, start }
      const secret = "FixtureSecretAtLeastSixteen"
      const credentials = [{ kind: "text", bytes: secret }] as const
      await expect(publish(run, [a], [pass], start, 0, [])).rejects.toThrow("Missing owned password inventory")
      await expect(
        publish(run, [a], [pass], start, 0, credentials, { "Fixture-Proof.json": { caseID: a.id, data: { value: secret } } }),
      ).rejects.toThrow("no result written")
      expect(await readdir(results)).toEqual([])
      const report = await publish(run, [a], [pass], start, 0, credentials, {
        "Fixture-Proof.json": { caseID: a.id, data: { value: "FixtureNonsecret" } },
      })
      const bytes = await Bun.file(path.join(results, "Fixture-Proof.json")).bytes()
      expect(report.artifacts["Fixture-Proof.json"]).toBe(digest(bytes))
      expect((await Bun.file(path.join(results, "report.json")).json()).complete).toBe(true)
      await expect(writeFile(path.join(results, "report.json"), "other", { flag: "wx" })).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("only the artifact's own final passing producer can publish it", async () => {
    const dir = await mkdtemp(path.join(await canonical(os.tmpdir(), "folder"), "Fixture-"))
    try {
      const results = path.join(dir, "results")
      await mkdir(results)
      const run = { root: dir, results, start }
      const credentials = [{ kind: "text", bytes: "FixtureSecretAtLeastSixteen" }] as const
      const missing = { ...a, id: "Fixture-Missing" }
      const candidate = (caseID: string) => ({ "Fixture-Proof.json": { caseID, data: { value: "FixtureNonsecret" } } })
      await expect(publish(run, [a], [pass], start, 0, credentials, candidate(missing.id))).rejects.toThrow("scheduled producing case")
      expect(await readdir(results)).toEqual([])
      const report = await publish(run, [a, missing], [pass], start, 1, credentials, {
        ...candidate(a.id),
        "Fixture-Missing-Proof.json": { caseID: missing.id, data: { value: "FixtureOther" } },
      })
      expect(report.result.map((row) => row.result)).toEqual(["invalidated", "not-run"])
      expect(report.artifacts).toEqual({})
      expect(await readdir(results)).toEqual(["report.json"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
