// ACF: CP-ocp-114 §2.2 steps 3-7, §2.2a (N-07). An enrolled start's N half on the real store: the vault's one
// parent-folder walk and the folder comparison before any lease, the exact home lease with the start's one contender
// window, and the bootstrap's fixed fact with N's local surface. One discriminating pair per condition. Synthetic IDs.
import { peerStore } from "./fixture/interlink-peer-store"
import { afterEach, describe, expect, test } from "bun:test"
import { chmod, link, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { InterlinkNetworkBootstrap as Bootstrap } from "@opencode/core/acf/interlink/network/bootstrap"
import { InterlinkNetworkStore as Store } from "@opencode/core/acf/interlink/network/store"
import { InterlinkNetworkText as text } from "@opencode/core/acf/interlink/network/text"
import type { NTestControls } from "@opencode/core/acf/interlink/network/test"
import { actualValidity } from "../../core/test/acf/interlink/network/identity.fixtures"
import { addEnd, holder, publish, revoke, storeFixture } from "../../core/test/acf/interlink/network/store.fixtures"
import type { StoreFixture } from "../../core/test/acf/interlink/network/store.fixtures"
import { InterlinkPeer } from "../src/interlink-peer"

const windows = process.platform === "win32"
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const opened: StoreFixture[] = []
afterEach(async () => {
  peerStore.stubWalk = false
  peerStore.cut = undefined
  peerStore.leaseFault = undefined
  for (const f of opened.splice(0)) {
    try {
      f.vault.close() // Its remaining fixture leases with it; a vault a test already released is closed already.
    } catch {}
    if (!windows) await chmod(f.root, 0o700).catch(() => {})
    await rm(f.root, { recursive: true, force: true })
  }
})

/** A two-home store whose certificates are valid now, so a real transport could open. */
async function fixture(options: { now?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "n07-start-"))
  const f = await storeFixture(
    root,
    {},
    options.now === false ? {} : { validity: actualValidity(), clock: () => Date.now() },
  )
  opened.push(f)
  return f
}

/** Home A as a running start holds it: its fixture helper lease is exchanged for a service lease. */
function serviceLease(f: StoreFixture, controls: NTestControls = {}) {
  f.leaseA.release()
  const lease = f.vault.lease(f.pathsA.home, holder("service"))
  if ("type" in lease) throw new Error("Fixture lease unexpectedly busy")
  const prepared: Bootstrap.Prepared = { vault: f.vault, reference: f.referenceA, paths: f.pathsA, controls }
  return { lease, prepared }
}

/** A proved active grant's fixed input. */
type Active = Extract<Bootstrap.Fixed, { fact: { type: "active" } }>

/** The start's one database path, inside home A's data folder. */
const database = (f: StoreFixture) => path.join(f.pathsA.data, "opencode.db")

const boot = (handle: Bootstrap.NetworkBootstrap) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const fixed = yield* handle.bootstrap(scope)
    return { fixed, scope }
  })

describe("before the lease: the vault's parent folders and the folders the reference names", () => {
  test.if(windows)("Windows: the real scratch chain is refused as the vault fact, before any lease", async () => {
    const f = await fixture()
    const leases = await readdir(path.join(f.root, "vault", "leases"))
    const prepared = await Bootstrap.prepare(f.referenceA, f.pathsA, database(f))
    expect("vault" in prepared).toBe(false)
    const fixed = prepared as Bootstrap.Fixed
    expect(fixed.fact.type).toBe("unavailable")
    if (fixed.fact.type !== "unavailable") return
    expect(fixed.fact.failure.cause).toBe("vault")
    expect(fixed.fact.failure.observation).toContain("The vault's folder chain is not safe at")
    expect(fixed.fact.failure.observation.startsWith(text.off.vault)).toBe(true)
    // Never `absent`, never a guessed own ID; nothing written in the vault.
    expect("ownServiceID" in fixed).toBe(false)
    expect(await readdir(path.join(f.root, "vault", "leases"))).toEqual(leases)
    // TEST-ONLY STUB control: the same reference with the walk dropped is prepared.
    peerStore.stubWalk = true
    const stubbed = await Bootstrap.prepare(f.referenceA, f.pathsA, database(f))
    expect("vault" in stubbed).toBe(true)
    if ("vault" in stubbed) Bootstrap.abandon(stubbed)
  })

  test.if(!windows)("Linux: a parent other accounts can write is refused; the safe chain is prepared", async () => {
    const f = await fixture()
    const safe = await Bootstrap.prepare(f.referenceA, f.pathsA, database(f))
    expect("vault" in safe).toBe(true)
    if ("vault" in safe) Bootstrap.abandon(safe)
    await chmod(f.root, 0o757)
    const unsafe = (await Bootstrap.prepare(f.referenceA, f.pathsA, database(f))) as Bootstrap.Fixed
    expect(unsafe.fact).toMatchObject({ type: "unavailable", failure: { cause: "vault" } })
    if (unsafe.fact.type === "unavailable")
      expect(unsafe.fact.failure.observation).toContain(`not safe at ${JSON.stringify(f.root)}`)
  })

  test("a reference naming other folders is links off before any lease; its own folders are prepared", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows: the scratch chain is unsafe (see the case above).
    const copied = (await Bootstrap.prepare(f.referenceA, f.pathsB, database(f))) as Bootstrap.Fixed
    expect(copied.fact).toMatchObject({ type: "unavailable", failure: { cause: "home-mismatch" } })
    const own = await Bootstrap.prepare(f.referenceA, f.pathsA, database(f))
    expect("vault" in own).toBe(true)
    if ("vault" in own) Bootstrap.abandon(own)
  })

  test("C-4: a moved or renamed home, case-only included, is the same links-off fact before any lease through the managed start on every OS; its folders through an alias, or the home restored, start", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    f.leaseA.release() // Only the vault holds the home's lease; nothing is open inside the home.
    const leases = path.join(f.root, "vault", "leases")
    const listed = await readdir(leases)
    const roots = (home: string) => ({
      data: path.join(home, "data", "opencode"),
      state: path.join(home, "state", "opencode"),
    })
    // The managed start as the CLI runs it: the record's home, the data and state folders it actually uses.
    const start = (home: string) =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const started = yield* InterlinkPeer.enrolled(f.referenceA, roots(home), {
              database: path.join(roots(home).data, "opencode.db"),
              incumbent: Effect.succeed(false),
              window: () => performance.now() + 2_000,
            })
            if (started.type !== "off") return started.type
            return (yield* boot(started.peer)).fixed.fact
          }),
        ),
      )
    // Valid but different: the start reaches the enrolled folders through an alias, or (Windows) in another case.
    const alias = path.join(f.root, "home-a-alias")
    await symlink(f.pathsA.home, alias, windows ? "junction" : "dir")
    for (const home of [alias, ...(windows ? [f.pathsA.home.toUpperCase()] : [])])
      expect([home, await start(home)]).toEqual([home, "leased"])
    // Invalid: renamed in case only (on Windows the old spelling still opens it) or moved to another name, so the
    // recorded home no longer resolves; then restored.
    for (const name of ["HOME-A", "home-a-renamed"]) {
      const renamed = path.join(f.root, name)
      await rename(f.pathsA.home, `${f.pathsA.home}-step`)
      await rename(`${f.pathsA.home}-step`, renamed)
      expect([name, await start(renamed)]).toEqual([
        name,
        {
          type: "unavailable",
          failure: {
            cause: "home-mismatch",
            observation: text.failure(
              "home-mismatch",
              "The enrollment reference does not name these folders and this vault",
            ),
            since: expect.any(Number),
          },
        },
      ])
      await rename(renamed, `${f.pathsA.home}-step`)
      await rename(`${f.pathsA.home}-step`, f.pathsA.home)
    }
    // No lease was created by any refusal; the restored home starts again.
    expect(await readdir(leases)).toEqual(listed)
    expect(await start(f.pathsA.home)).toBe("leased")
  })
  test("the location rule skips only the start's recorded home when it is positively missing; every other folder stays strict", async () => {
    const f = await fixture()
    const missing = path.join(f.root, "Fixture-gone")
    const open = (options: Parameters<typeof Store.open>[1]) =>
      Store.open(f.vault.path, options).then(
        (vault) => (vault.close(), "opened"),
        (error: Error) => error.message,
      )
    // Valid: a recorded home moved away holds nothing the vault could overlap.
    expect(await open({ outsideIfPresent: missing })).toBe("opened")
    // Invalid: the same missing folder as one of the actual roots, as the helper passes them, still refuses.
    expect(await open({ outside: [missing] })).not.toBe("opened")
    // Invalid: a recorded home that is present and holds the vault keeps the overlap refusal.
    expect(await open({ outsideIfPresent: f.root })).toBe(
      "The private store must stay outside every enrolled copy root",
    )
  })

  test("the start's database outside this home is links off before any lease; inside its data folder it is prepared", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    for (const [outside, reason] of [
      [path.join(f.root, "opencode.db"), "The service database is not inside this home's folder"],
      [path.join(f.pathsB.data, "opencode.db"), "The service database is not inside this home's folder"],
      [":memory:", "The service database path is not absolute"],
    ]) {
      const refused = (await Bootstrap.prepare(f.referenceA, f.pathsA, outside!)) as Bootstrap.Fixed
      expect([outside, refused.fact]).toMatchObject([
        outside,
        {
          type: "unavailable",
          failure: { cause: "home-mismatch", observation: text.failure("home-mismatch", reason) },
        },
      ])
    }
    const inside = await Bootstrap.prepare(f.referenceA, f.pathsA, database(f))
    expect("vault" in inside).toBe(true)
    if ("vault" in inside) Bootstrap.abandon(inside)
  })

  test("a database name in this home that leads to another object is refused; one regular file there is prepared", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    const foreign = path.join(f.root, "foreign.db")
    await writeFile(foreign, "fixture")
    // Each refusal reports the shape it observed, never a generic "outside" for a link inside the home.
    const refused = async (name: string, reason: string) => {
      const result = (await Bootstrap.prepare(f.referenceA, f.pathsA, name)) as Bootstrap.Fixed
      expect([name, result.fact]).toMatchObject([
        name,
        {
          type: "unavailable",
          failure: { cause: "home-mismatch", observation: text.failure("home-mismatch", reason) },
        },
      ])
    }
    const unsupported = "In 1a the database must be one regular file under one name inside this home"
    // A second name of the outside file (a hard link), inside the data folder.
    const linked = path.join(f.pathsA.data, "linked.db")
    await link(foreign, linked)
    await refused(linked, `The service database file has other names (hard links). ${unsupported}`)
    // A folder at the name.
    const folder = path.join(f.pathsA.data, "folder.db")
    await mkdir(folder)
    await refused(folder, "The service database path names a folder or special file, not a database file")
    if (!windows) {
      // A symbolic link from inside the home to the outside file; and one that leads nowhere.
      const alias = path.join(f.pathsA.data, "alias.db")
      await symlink(foreign, alias)
      await refused(alias, `The service database path is a link. ${unsupported}; a link is not supported`)
      const dangling = path.join(f.pathsA.data, "dangling.db")
      await symlink(path.join(f.root, "absent.db"), dangling)
      await refused(dangling, `The service database path is a link. ${unsupported}; a link is not supported`)
    }
    // A spelling the Bun driver trims before opening names another leaf: refused, whatever the spelled leaf is. On
    // Linux the checked leaf is a regular in-home file while the trimmed one is an alias to the outside file.
    const spaced = `${path.join(f.pathsA.data, "spaced.db")} `
    if (!windows) {
      await writeFile(spaced, "fixture")
      await symlink(foreign, spaced.trimEnd())
    }
    await refused(
      spaced,
      "The service database path begins or ends with spaces, which the database driver would trim to another name",
    )
    // Opposites: one regular file under one name, and a positively absent name, both in the data folder.
    const regular = path.join(f.pathsA.data, "regular.db")
    await writeFile(regular, "fixture")
    for (const name of [regular, database(f)]) {
      const prepared = await Bootstrap.prepare(f.referenceA, f.pathsA, name)
      expect([name, "vault" in prepared]).toEqual([name, true])
      if ("vault" in prepared) Bootstrap.abandon(prepared)
    }
  })

  test("a missing key folder does not hide the proved grant: active with open off, and retired, both still proved", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    f.leaseA.release()
    f.leaseB.release()
    f.vault.close()
    await rm(path.join(f.root, "vault", "keys"), { recursive: true, force: true })
    const prepared = await Bootstrap.prepare(f.referenceA, f.pathsA, database(f))
    if (!("vault" in prepared))
      throw new Error(`not prepared: ${JSON.stringify("fact" in prepared ? prepared.fact : prepared.fixed.fact)}`)
    const lease = Bootstrap.lease(prepared, holder("service"))
    if (!("release" in lease)) throw new Error("Fixture lease unexpectedly not taken")
    const { fixed, scope } = await run(boot(Bootstrap.handle(prepared, lease)))
    expect(fixed.fact).toMatchObject({ type: "active", own: { serviceID: f.a.serviceID } })
    if (fixed.fact.type !== "active") return
    const surface = fixed as Active
    surface.registerHandlers({ receive: () => Effect.die("unused"), query: () => Effect.die("unused") })
    expect(await run(surface.openDispatch(() => Effect.void))).toMatchObject({
      type: "off",
      failure: { cause: "identity" },
    })
    await run(Scope.close(scope, Exit.void))
    await Bootstrap.release(prepared, lease)

    // A proved end needs no key folder either.
    const g = await fixture({ now: false })
    publish(g, addEnd(g, revoke(g, g.a)))
    g.leaseA.release()
    g.leaseB.release()
    g.vault.close()
    await rm(path.join(g.root, "vault", "keys"), { recursive: true, force: true })
    const ended = await Bootstrap.prepare(g.referenceA, g.pathsA, database(g), { clock: g.clock })
    if (!("vault" in ended))
      throw new Error(`not prepared: ${JSON.stringify("fact" in ended ? ended.fact : ended.fixed.fact)}`)
    const endedLease = Bootstrap.lease(ended, holder("service"))
    if (!("release" in endedLease)) throw new Error("Fixture lease unexpectedly not taken")
    const retired = await run(boot(Bootstrap.handle(ended, endedLease)))
    expect(retired.fixed.fact.type).toBe("retired")
    await run(Scope.close(retired.scope, Exit.void))
    await Bootstrap.release(ended, endedLease)
  })

  test("a vault inside this home's folders is refused; outside them it is prepared", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    const containing = { ...f.pathsA, home: f.root }
    const inside = (await Bootstrap.prepare(
      { ...f.referenceA, homeRoot: f.root },
      containing,
      database(f),
    )) as Bootstrap.Fixed
    expect(inside.fact).toMatchObject({ type: "unavailable", failure: { cause: "vault" } })
    if (inside.fact.type === "unavailable")
      expect(inside.fact.failure.observation).toContain("outside every enrolled copy root")
  })
})

describe("N1: the start's home is its record's own, and the record's binding holds before the lease", () => {
  const roots = (home: string) => ({
    data: path.join(home, "data", "opencode"),
    state: path.join(home, "state", "opencode"),
  })
  const outcome = async (f: StoreFixture, paths: Store.FolderPaths, controls: NTestControls = {}) => {
    const result = await Bootstrap.prepare(f.referenceA, paths, path.join(paths.data, "opencode.db"), controls)
    if ("vault" in result) Bootstrap.abandon(result)
    if ("unproved" in result) Bootstrap.abandon(result.unproved)
    return "vault" in result ? "prepared" : "unproved" in result ? result.fixed.fact : result.fact
  }
  const off = (cause: "home-mismatch", observation: string) => ({
    type: "unavailable" as const,
    failure: { cause, observation: text.failure(cause, observation), since: expect.any(Number) },
  })
  const notBound = "The actual home, data or state folder does not match its binding"
  const window = (ms: number) => {
    let deadline: number | undefined
    return () => (deadline ??= performance.now() + ms)
  }

  test("the start passes no home: its record's home is leased; a copy beside or nested inside it is links off at once, never contending", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    f.leaseA.release()
    const options = (paths: { data: string }) => ({
      database: path.join(paths.data, "opencode.db"),
      incumbent: Effect.succeed(false),
      window: window(5_000),
    })
    const scope = await run(Scope.make())
    // Valid: only the folders the start actually uses, data and state; the home is the record's own.
    const original = await run(
      InterlinkPeer.enrolled(f.referenceA, roots(f.pathsA.home), options(f.pathsA)).pipe(Scope.provide(scope)),
    )
    expect(original.type).toBe("leased")
    // While the original runs, a copy carrying its reference: beside it, or nested inside its home.
    for (const copy of [path.join(f.root, "home-a-copy"), path.join(f.pathsA.home, "Fixture-copy")]) {
      for (const folder of Object.values(roots(copy))) await mkdir(folder, { recursive: true })
      const started = performance.now()
      const result = await run(Effect.scoped(InterlinkPeer.enrolled(f.referenceA, roots(copy), options(roots(copy)))))
      expect([copy, result.type]).toEqual([copy, "off"])
      expect(performance.now() - started).toBeLessThan(1_000)
    }
    // The nested copy's own refusal is the binding, not the database rule.
    expect(await outcome(f, { home: f.pathsA.home, ...roots(path.join(f.pathsA.home, "Fixture-copy")) })).toEqual(
      off("home-mismatch", notBound),
    )
    await run(Scope.close(scope, Exit.void))
    expect("type" in f.vault.lease(f.pathsA.home, holder())).toBe(false)
  })

  test("a renamed data or state folder, named by its new spelling, is links off before the lease; restored, it is prepared", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    f.leaseA.release()
    const leases = path.join(f.root, "vault", "leases")
    const listed = await readdir(leases)
    for (const name of ["data", "state"] as const) {
      const folder = path.join(f.pathsA.home, name)
      await rename(folder, `${folder}-renamed`)
      const moved = { ...f.pathsA, [name]: path.join(`${folder}-renamed`, "opencode") }
      expect([name, await outcome(f, moved)]).toEqual([name, off("home-mismatch", notBound)])
      await rename(`${folder}-renamed`, folder)
    }
    expect(await readdir(leases)).toEqual(listed)
    expect(await outcome(f, f.pathsA)).toBe("prepared")
  })

  test("the registry guard held past the setup wait is store-busy before the lease; free, the same start is prepared", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    f.leaseA.release()
    const io = windows
      ? (await import("../../core/src/acf/interlink/network/store.win32")).InterlinkNetworkStoreWin32.make()
      : (await import("../../core/src/acf/interlink/network/store.posix")).InterlinkNetworkStorePosix.make()
    io.directory(f.vault.path, false) // A POSIX lock is taken through its held private parent.
    const held = io.lock(path.join(f.vault.path, "registry.lock"), false)
    if (!held) throw new Error("Fixture guard unexpectedly busy")
    try {
      const controls = { settings: { registrySetupWaitMs: 100 } }
      expect(await outcome(f, f.pathsA, controls)).toEqual({
        type: "unavailable" as const,
        failure: { cause: "store-busy" as const, observation: text.failure("store-busy"), since: expect.any(Number) },
      })
    } finally {
      held()
      io.close()
    }
    expect(await outcome(f, f.pathsA)).toBe("prepared")
  })

  describe("a registry busy past its wait leaves the binding unproved: the start still fences on the exact home lease, and never keeps it", () => {
    const busyStore = {
      cause: "store-busy" as const,
      observation: text.failure("store-busy"),
      since: expect.any(Number),
    }
    /** The fixture's vault guard held from this process, as a long registry write elsewhere would hold it. */
    const guarded = async (f: StoreFixture, perform: () => Promise<void>) => {
      const io = windows
        ? (await import("../../core/src/acf/interlink/network/store.win32")).InterlinkNetworkStoreWin32.make()
        : (await import("../../core/src/acf/interlink/network/store.posix")).InterlinkNetworkStorePosix.make()
      io.directory(f.vault.path, false) // A POSIX lock is taken through its held private parent.
      const held = io.lock(path.join(f.vault.path, "registry.lock"), false)
      if (!held) throw new Error("Fixture guard unexpectedly busy")
      try {
        await perform()
      } finally {
        held()
        io.close()
      }
    }
    /** The managed start; when it is links off, whether its lease is free while its own scope is still open. */
    const start = (f: StoreFixture, ms: number, incumbent: Effect.Effect<boolean> = Effect.succeed(false)) =>
      run(
        Effect.scoped(
          Effect.gen(function* () {
            const started = yield* InterlinkPeer.enrolled(f.referenceA, roots(f.pathsA.home), {
              database: database(f),
              incumbent,
              window: window(ms),
              controls: { settings: { registrySetupWaitMs: 100 } },
            })
            if (started.type !== "off") return started
            const probe = f.vault.lease(f.pathsA.home, holder())
            const freeInScope = !("type" in probe)
            if (!("type" in probe)) probe.release()
            return { type: "off" as const, fact: (yield* boot(started.peer)).fixed.fact, freeInScope }
          }),
        ),
      )

    test("held: contention, never a native start; let go mid-window or free: links off with the lease free at once; the guard free: leased", async () => {
      const f = await fixture()
      peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
      await guarded(f, async () => {
        // Invalid to cross: a helper holds this home's lease (the fixture's). Contention as before N1: no native start,
        // the window ends busy naming that helper.
        const started = performance.now()
        const fenced = await start(f, 300)
        expect(performance.now() - started).toBeGreaterThanOrEqual(290)
        expect(fenced).toMatchObject({ type: "busy" })
        if (fenced.type === "busy") expect(fenced.message).toContain(`an enrollment helper, PID ${process.pid}`)
        // The holder lets go during the contention: the lease then taken is let go at once, links off, never leased.
        const released = await start(
          f,
          5_000,
          Effect.sync(() => (f.leaseA.release(), false)),
        )
        expect(released).toEqual({ type: "off", fact: { type: "unavailable", failure: busyStore }, freeInScope: true })
        // Valid: no holder at all: the free lease is let go at once and the start is links off with the cause named.
        expect(await start(f, 300)).toEqual({
          type: "off",
          fact: { type: "unavailable", failure: busyStore },
          freeInScope: true,
        })
      })
      // The guard free, the binding is proved and the same start keeps its lease.
      expect((await start(f, 300)).type).toBe("leased")
    })

    test("a lease fault proves no free home: the start keeps fencing, unverified at the window, never native; a fault after a Busy in the check is fenced too", async () => {
      const f = await fixture()
      peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
      f.leaseA.release()
      await guarded(f, async () => {
        // Invalid: every acquisition faults, from the first. No native start and no exit 75: unverified at the window.
        peerStore.leaseFault = new Error("Fixture lease fault")
        const started = performance.now()
        const faulted = await start(
          f,
          300,
          Effect.sync(() => ((peerStore.leaseFault = new Error("Fixture lease fault")), false)),
        )
        peerStore.leaseFault = undefined
        expect(performance.now() - started).toBeGreaterThanOrEqual(290)
        expect(faulted.type).toBe("unverified")
        // Nothing was seen held: the unproved wording, never the held one, and the way back named.
        if (faulted.type === "unverified") {
          expect(faulted.message.startsWith(text.bindingUnverified)).toBe(true)
          expect(faulted.message).not.toContain("identity held")
          expect(faulted.message).toContain("disable-startup")
        }
        // Valid but different: one fault, then the lease answers free: links off with the busy cause, the lease free.
        peerStore.leaseFault = new Error("Fixture lease fault")
        expect(await start(f, 5_000)).toEqual({
          type: "off",
          fact: { type: "unavailable", failure: busyStore },
          freeInScope: true,
        })
        // The pre-lease check meets the busy guard, then faults: still fenced. Held: contention, ending busy.
        let checks = 0
        peerStore.cut = (name) => {
          if (name === "binding-check" && ++checks === 2) throw new Error("Fixture check fault")
        }
        const relock = f.vault.lease(f.pathsA.home, holder())
        if ("type" in relock) throw new Error("Fixture lease unexpectedly busy")
        expect((await start(f, 300)).type).toBe("busy")
        expect(checks).toBe(2) // The second check ran and faulted.
        relock.release()
        // Free: links off with the fault's own cause, the lease free.
        checks = 0
        expect(await start(f, 300)).toEqual({
          type: "off",
          fact: {
            type: "unavailable",
            failure: { cause: "vault", observation: text.failure("vault"), since: expect.any(Number) },
          },
          freeInScope: true,
        })
        expect(checks).toBe(2)
        // Busy once, then the check faults, and every lease probe faults: unverified with the binding wording, which
        // claims no registry cause, and no holder.
        checks = 0
        peerStore.leaseFault = new Error("Fixture lease fault")
        const both = await start(
          f,
          300,
          Effect.sync(() => ((peerStore.leaseFault = new Error("Fixture lease fault")), false)),
        )
        peerStore.leaseFault = undefined
        expect(checks).toBe(2) // The injected check fault was reached, not only a registry timeout.
        expect(both.type).toBe("unverified")
        if (both.type === "unverified") expect(both.message.startsWith(text.bindingUnverified)).toBe(true)
        peerStore.cut = undefined
      })
    })
  })
})
describe("the exact home lease, immediately before start, within the start's one contender window", () => {
  const options = (window: number, incumbent = Effect.succeed(false), controls?: NTestControls, f?: StoreFixture) => {
    let deadline: number | undefined
    return {
      database: f === undefined ? opened.at(-1)!.pathsA.data + path.sep + "opencode.db" : database(f),
      incumbent,
      window: () => (deadline ??= performance.now() + window),
      controls,
    }
  }

  test("a held lease with no usable registration ends the window busy, naming the holder; never a native start", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    const scope = await run(Scope.make())
    const started = performance.now()
    const result = await run(InterlinkPeer.enrolled(f.referenceA, f.pathsA, options(300)).pipe(Scope.provide(scope)))
    expect(performance.now() - started).toBeGreaterThanOrEqual(290)
    expect(result.type).toBe("busy")
    if (result.type !== "busy") return
    expect(result.message.startsWith("INTERLINK_ENROLLED_START_BUSY: ")).toBe(true)
    expect(result.message).toContain(`an enrollment helper, PID ${process.pid}, started fixture-process`)
    expect(result.message).toContain(JSON.stringify(f.pathsA.home))
    await run(Scope.close(scope, Exit.void))
    // The helper's lease is untouched.
    expect("type" in f.vault.lease(f.pathsA.home, holder())).toBe(true)
  })

  test("after a definitive Busy, later lease faults keep the fence but end unverified, naming no holder", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    // Mid-contention the holder releases and the home folder is moved away: every later acquisition faults.
    const moved = `${f.pathsA.home}-moved`
    let probes = 0
    const incumbent = Effect.promise(async () => {
      if (++probes === 1) {
        f.leaseA.release()
        await rename(f.pathsA.home, moved)
      }
      return false
    })
    const started = performance.now()
    const result = await run(Effect.scoped(InterlinkPeer.enrolled(f.referenceA, f.pathsA, options(400, incumbent))))
    // The fence held to the deadline (no native start), and the result asserts no holder: not 75's busy.
    expect(performance.now() - started).toBeGreaterThanOrEqual(390)
    expect(probes).toBeGreaterThan(1)
    expect(result.type).toBe("unverified")
    if (result.type === "unverified") {
      expect(result.message.startsWith(text.leaseUnverified)).toBe(true)
      expect(result.message).toContain("disable-startup")
      expect(result.message).toContain(JSON.stringify(f.pathsA.home))
      expect(result.message).not.toContain("last record of its holder")
      expect(result.message).not.toContain("INTERLINK_ENROLLED_START_BUSY")
    }
    await rename(moved, f.pathsA.home)
    // Opposite: the same fault on the first acquisition, with no contention seen, is links off with native on.
    const prepared = await Bootstrap.prepare(f.referenceA, f.pathsA, database(f))
    if (!("vault" in prepared)) throw new Error("not prepared")
    await rename(f.pathsA.home, moved)
    expect(Bootstrap.lease(prepared, holder("service"))).toMatchObject({
      type: "fault",
      fixed: { fact: { type: "unavailable" } },
    })
    Bootstrap.abandon(prepared)
    await rename(moved, f.pathsA.home)
  })

  test("a first acquisition's fault is links off, and the unused vault closes then, not at the scope's end", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    f.leaseA.release()
    peerStore.leaseFault = new Store.StoreError("vault", "Fixture lease fault")
    const scope = await run(Scope.make())
    const result = await run(InterlinkPeer.enrolled(f.referenceA, f.pathsA, options(5_000)).pipe(Scope.provide(scope)))
    expect(result.type).toBe("off")
    // Closed while the start's scope still lives.
    expect(() => peerStore.opened.at(-1)!.lease(f.pathsA.home, holder())).toThrow("The private store is closed")
    await run(Scope.close(scope, Exit.void))
  })

  test("a malformed holder diagnostic, or one written for another home, is reported unreadable; busy stands", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    const leases = path.join(f.root, "vault", "leases")
    const named = (await readdir(leases)).filter((name) => name.endsWith(".json"))
    const homes = new Map<string, unknown>()
    for (const name of named) homes.set(name, (await Bun.file(path.join(leases, name)).json()).home)
    const wellFormed = { kind: "helper", pid: 1, birth: "fixture-birth", executable: "x" }
    // A malformed field beside this lease's own home; and well-formed fields written for another home.
    for (const sidecar of [
      (name: string) => ({ ...wellFormed, birth: { toString: null }, home: homes.get(name) }),
      () => ({ ...wellFormed, home: path.join(f.root, "Fixture-other-home") }),
    ]) {
      for (const name of named) await writeFile(path.join(leases, name), JSON.stringify(sidecar(name)))
      const result = await run(Effect.scoped(InterlinkPeer.enrolled(f.referenceA, f.pathsA, options(150))))
      expect(result.type).toBe("busy")
      if (result.type === "busy") {
        expect(result.message.startsWith("INTERLINK_ENROLLED_START_BUSY: ")).toBe(true)
        expect(result.message).toContain(
          "; the lease's last record of its holder (may be stale; not a live check): unreadable.",
        )
        expect(result.message).toContain("Registration controls cannot reach an unregistered holder.")
      }
    }
    // Opposite: each sidecar again names the home its lease was written for, and names its holder.
    for (const name of named)
      await writeFile(path.join(leases, name), JSON.stringify({ ...wellFormed, home: homes.get(name) }))
    const restored = await run(Effect.scoped(InterlinkPeer.enrolled(f.referenceA, f.pathsA, options(150))))
    expect(restored.type === "busy" && restored.message).toContain("an enrollment helper, PID 1, started fixture-birth")
  })

  test("a usable incumbent during contention is the clean result; the window is not waited out", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    const started = performance.now()
    const result = await run(
      Effect.scoped(InterlinkPeer.enrolled(f.referenceA, f.pathsA, options(5_000, Effect.succeed(true)))),
    )
    expect(result).toEqual({ type: "incumbent" })
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  test("a lease released within the window is taken, held through the scope and released after it", async () => {
    const f = await fixture()
    peerStore.stubWalk = true // TEST-ONLY STUB on Windows.
    let probes = 0
    const cuts: string[] = []
    const incumbent = Effect.sync(() => {
      if (++probes === 2) f.leaseA.release()
      return false
    })
    const controls: NTestControls = { cut: (name) => Effect.sync(() => cuts.push(name)) }
    const scope = await run(Scope.make())
    const result = await run(
      InterlinkPeer.enrolled(f.referenceA, f.pathsA, options(5_000, incumbent, controls)).pipe(Scope.provide(scope)),
    )
    expect(result.type).toBe("leased")
    expect(cuts).toEqual(["n.lease.acquired"])
    // Held: the helper cannot take it while the start's scope lives.
    expect("type" in f.vault.lease(f.pathsA.home, holder())).toBe(true)
    await run(Scope.close(scope, Exit.void))
    const again = f.vault.lease(f.pathsA.home, holder())
    expect("type" in again).toBe(false)
    if (!("type" in again)) again.release()
  })
})

describe("the bootstrap: this boot's fixed fact, from a positive proof or a fault before one", () => {
  test("active: the proved own grant, with N's actual local surface and its own ID", async () => {
    const f = await fixture()
    const { lease, prepared } = serviceLease(f)
    const { fixed, scope } = await run(boot(Bootstrap.handle(prepared, lease)))
    expect(fixed.fact).toMatchObject({ type: "active", own: { serviceID: f.a.serviceID } })
    if (fixed.fact.type === "absent") throw new Error("unreachable")
    const surface = fixed as Active
    for (const seam of [
      "validity",
      "labels",
      "resolve",
      "deliver",
      "query",
      "ownServiceID",
      "registerHandlers",
      "openDispatch",
      "dispatchState",
      "subscribe",
    ] as const)
      expect([seam, typeof surface[seam]]).toEqual([seam, "function"])
    expect(surface.ownServiceID?.()).toBe(f.a.serviceID)
    expect(surface.dispatchState?.()).toEqual({ type: "closed" })
    expect(surface.attemptDeadline).toBe(10_000)
    await run(Scope.close(scope, Exit.void))
    await Bootstrap.release(prepared, lease)
  })

  test("retired: the proved end alone reaches K; no transport, no own-ID seam", async () => {
    const f = await fixture({ now: false })
    publish(f, addEnd(f, revoke(f, f.a)))
    const { lease, prepared } = serviceLease(f, { clock: f.clock })
    const { fixed, scope } = await run(boot(Bootstrap.handle(prepared, lease)))
    expect(fixed.fact.type).toBe("retired")
    expect(Object.keys(fixed)).toEqual(["fact"])
    await run(Scope.close(scope, Exit.void))
    await Bootstrap.release(prepared, lease)
  })

  test("a registry guard busy for the setup wait is store-busy; free, the same boot is active", async () => {
    const f = await fixture()
    const { lease, prepared } = serviceLease(f, { settings: { registrySetupWaitMs: 150 } })
    const other = await Store.open(path.join(f.root, "vault"))
    const held = other.read()
    if ("type" in held) throw new Error("Fixture guard unexpectedly busy")
    const started = performance.now()
    const busy = await run(boot(Bootstrap.handle(prepared, lease)))
    expect(performance.now() - started).toBeGreaterThanOrEqual(140)
    expect(busy.fixed.fact).toMatchObject({ type: "unavailable", failure: { cause: "store-busy" } })
    expect("ownServiceID" in busy.fixed).toBe(false)
    held.release()
    other.close()
    const free = await run(boot(Bootstrap.handle(prepared, lease)))
    expect(free.fixed.fact.type).toBe("active")
    for (const value of [busy, free]) await run(Scope.close(value.scope, Exit.void))
    await Bootstrap.release(prepared, lease)
  })

  test("a fault before proof is the fixed unavailable fact, its cause kept and no error text shown; interruption propagates", async () => {
    const f = await fixture()
    // A binding that is not these folders' (the other home's), met at attach after the early comparison passed: the
    // late tuple mismatch, `attach` (2.2a), with the store's own message. The early refusal is the copy case above.
    const { lease, prepared } = serviceLease(f)
    const mismatch = await run(
      boot(Bootstrap.handle({ ...prepared, reference: { ...f.referenceA, bindingID: f.referenceB.bindingID } }, lease)),
    )
    expect(mismatch.fixed.fact).toMatchObject({ type: "unavailable", failure: { cause: "attach" } })
    if (mismatch.fixed.fact.type === "unavailable")
      expect(mismatch.fixed.fact.failure.observation.startsWith(`${text.off.attach} Observed: `)).toBe(true)
    expect("ownServiceID" in mismatch.fixed).toBe(false)
    // A test fault at the attach cut, before the guarded proof: `attach`, not the unattributed `vault`.
    const atAttach = await run(
      boot(
        Bootstrap.handle(
          {
            ...prepared,
            controls: { cut: (name) => (name === "n.bootstrap.before-attach" ? Effect.die("fixture") : Effect.void) },
          },
          lease,
        ),
      ),
    )
    expect(atAttach.fixed.fact).toMatchObject({ type: "unavailable", failure: { cause: "attach" } })
    await run(Scope.close(atAttach.scope, Exit.void))
    // A defect, not a store error: `vault` with its template only, never the defect's text.
    const defect = await run(
      boot(
        Bootstrap.handle({ ...prepared, controls: { cut: () => Effect.die(new Error("secret-fixture-text")) } }, lease),
      ),
    )
    expect(defect.fixed.fact).toMatchObject({
      type: "unavailable",
      failure: { cause: "vault", observation: text.off.vault },
    })
    // An interruption is not a fault: it is not turned into a fact.
    const scope = await run(Scope.make())
    const exit = await Effect.runPromiseExit(
      Bootstrap.handle({ ...prepared, controls: { cut: () => Effect.interrupt } }, lease).bootstrap(scope),
    )
    expect(Exit.hasInterrupts(exit)).toBe(true)
    for (const value of [mismatch, defect]) await run(Scope.close(value.scope, Exit.void))
    await run(Scope.close(scope, Exit.void))
    await Bootstrap.release(prepared, lease)
  })

  test("a proved active grant whose certificate expired stays active; open is off with the identity cause", async () => {
    const f = await fixture()
    const later = () => Date.now() + 2 * 365 * 86_400_000
    const { lease, prepared } = serviceLease(f, { clock: later })
    const { fixed, scope } = await run(boot(Bootstrap.handle(prepared, lease)))
    expect(fixed.fact.type).toBe("active")
    const surface = fixed as Active
    const handlers = { receive: () => Effect.die("unused"), query: () => Effect.die("unused") }
    // K registers its handlers before it opens; N's open checks the credential first.
    surface.registerHandlers!(handlers)
    const result = await run(surface.openDispatch!(() => Effect.void))
    expect(result).toMatchObject({ type: "off", failure: { cause: "identity" } })
    // Rendered by N's single renderer: the identity template, the store's own wording as its detail.
    if (result.type === "off")
      expect(result.failure.observation).toBe(
        `${text.off.identity} Observed: The certificate does not match its grant or current local profile`,
      )
    // The grant's authority is untouched by the credential fault.
    const valid = await run(surface.validity(f.a.serviceID, f.context))
    if ("type" in valid) throw new Error("validity unexpectedly busy")
    // The own grant still reads valid; the snapshot holds the registry guard until it is released.
    expect(valid.value.type).toBe("valid")
    valid.release()
    // Control: the same grant at the real time passes the credential check and reaches the listener's cut.
    let bound = false
    const now = await run(
      boot(
        Bootstrap.handle(
          {
            ...prepared,
            controls: {
              transport: {
                beforeBind: () =>
                  Effect.suspend(() => {
                    bound = true
                    return Effect.fail(new Error("fixture: no listener"))
                  }),
              },
            },
          },
          lease,
        ),
      ),
    )
    const current = now.fixed as Active
    current.registerHandlers!(handlers)
    expect(await run(current.openDispatch!(() => Effect.void))).toMatchObject({
      type: "off",
      failure: { cause: "listener" },
    })
    expect(bound).toBe(true)
    for (const value of [scope, now.scope]) await run(Scope.close(value, Exit.void))
    await Bootstrap.release(prepared, lease)
  })

  test("the pre-registry pause holds construction; the guard's two seconds are not a whole-bootstrap deadline", async () => {
    const f = await fixture()
    const gate = await run(Deferred.make<void>())
    const { lease, prepared } = serviceLease(f, {
      settings: { registrySetupWaitMs: 100 },
      cut: (name) => (name === "n.bootstrap.before-registry" ? Deferred.await(gate) : Effect.void),
    })
    const scope = await run(Scope.make())
    const fiber = Effect.runFork(Bootstrap.handle(prepared, lease).bootstrap(scope))
    await Bun.sleep(400)
    expect(fiber.pollUnsafe()).toBeUndefined()
    await run(Deferred.succeed(gate, undefined))
    const fixed = await run(Fiber.join(fiber))
    expect(fixed.fact.type).toBe("active")
    await run(Scope.close(scope, Exit.void))
    await Bootstrap.release(prepared, lease)
  })
})

describe("the fixed input's type", () => {
  test("forbids an own-ID seam beside an unavailable fact and an ordinary off(not-active) beside absent", () => {
    // @ts-expect-error An own-ID seam needs a proved active grant.
    const unavailableWithID: Bootstrap.Fixed = {
      fact: { type: "unavailable", failure: { cause: "vault", observation: "fixture", since: 0 } },
      ownServiceID: () => null,
    }
    const failure = { cause: "not-active", observation: "fixture", since: 0 } as const
    // @ts-expect-error Only the marker's branded failure may sit beside an absent fact.
    const plainAbsent: Bootstrap.Fixed = { fact: { type: "absent" }, dispatchState: () => ({ type: "off", failure }) }
    expect([unavailableWithID.fact.type, plainAbsent.fact.type]).toEqual(["unavailable", "absent"])
  })
})
