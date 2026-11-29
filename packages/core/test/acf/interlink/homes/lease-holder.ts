// CP-ocp-115: a standalone holder of one fixture home's enrolled-start lease, for the daily launcher's exit-75 classifier
// test (L-75, CP-ocp-114 2.2a; the test itself is the v2 lead's). It is H-LEASE-HANG's holder as a separate process: an
// owned enrolled start of fixture home A, held at N's `n.lease.acquired` cut before any registration, so that a real
// enrolled start of A run by the caller meets the held lease and exits 75 with the `INTERLINK_ENROLLED_START_BUSY:` line.
//
// One run, Windows only, ordinary lane: A's vault is the account-folder fixture vault `ACF\interlink\vault-fixtures\
// cp115-<run>`, created and released by this program (CP-ocp-115 32); its ancestors are walked by N's own custody check,
// so the caller's ordinary start can use it. The run root's files are the protocol. Each signal this program writes
// appears complete, by one rename from a name only it writes; the caller's two are any entry (`release`) and a JSON
// acknowledgement (`done`), which the caller should write the same way:
//   lease-held.json      the lease is held: everything a contender needs to start A, and the `done` it must write
//   release              the caller asks for the lease back
//   lease-released.json  the held start was killed at its cut; the lease is free of it
//   done                 {"kind":"cp115-lease-holder-done","run":<run>,"fixtureRun":<id>,"joined":true,"detachedStopped":true}:
//                        the caller joined every process it started for A and proved its detached starts stopped
//   result.json          the outcome, written last, whatever happened (or results\result.json if the root refuses it)
// A hold that is never released ends itself after `holdSeconds`, and a run never acknowledged after `teardownSeconds`
// (both measured on the monotonic clock). An interrupt (SIGINT, SIGTERM) releases at once and skips the acknowledgement.
// Teardown always kills and joins this program's own children. It releases the vault only when the caller acknowledged
// completion, A has no registration and its port is free, nothing is unresolved and the vault is the very folder made at
// enrollment; otherwise the vault is kept and the result says why. (No owned read of A's lease is made: the harness's
// lease probe serves the run root's scratch vault only.) A kept vault is released later only by this program's
// `--release-kept`, on the owner's recorded decision (`releaseKept`). The run root stays, as every CP-115 run root does.
import { createHash } from "node:crypto"
import { lstat, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { applyAccountVaultRelease, planAccountVaultRelease, type Release } from "./account-vault"
import { controlled, enrolledReference, liveIncarnation, loadRun, peerHelper } from "./control"
import { Homes } from "./home"
import {
  accountFixtureNames, canonical, entry, homeRoots, launcherEnv, launcherShapeProblems, object, sameStoredName, writeNew,
} from "./manifest"
import { leaseRecords } from "./n-suites"

/** The run names this holder takes: its vault is then `cp115-<run>`, which the vault release accepts. */
export const holderRun = /^lease-holder-[a-z0-9-]{1,40}$/
export const doneKind = "cp115-lease-holder-done"

export const signals = {
  held: "lease-held.json",
  release: "release",
  released: "lease-released.json",
  done: "done",
  result: "result.json",
} as const

export type Limits = { readonly holdSeconds: number; readonly teardownSeconds: number }
export const limits = {
  hold: { default: 180, max: 1800 },
  teardown: { default: 300, max: 3600 },
} as const

/** `--hold-seconds=N --teardown-seconds=N`, each a whole number of seconds from 1 to its maximum; nothing else. */
export function parseLimits(args: readonly string[]): Limits {
  let holdSeconds: number = limits.hold.default
  let teardownSeconds: number = limits.teardown.default
  for (const arg of args) {
    const match = /^--(hold|teardown)-seconds=([1-9][0-9]{0,4})$/.exec(arg)
    if (!match) throw new Error(`Unknown holder option: ${arg}`)
    const value = Number(match[2])
    if (match[1] === "hold") {
      if (value > limits.hold.max) throw new Error(`--hold-seconds is at most ${limits.hold.max}`)
      holdSeconds = value
    } else {
      if (value > limits.teardown.max) throw new Error(`--teardown-seconds is at most ${limits.teardown.max}`)
      teardownSeconds = value
    }
  }
  return { holdSeconds, teardownSeconds }
}

/** Write a signal file once: a name only this process writes, then one rename onto the free final name. */
export async function signal(root: string, name: string, value: unknown) {
  const final = path.join(root, name)
  if (await entry(final)) throw new Error(`The signal ${name} already exists`)
  const temporary = path.join(root, `.${name}.${process.pid}.tmp`)
  await writeFile(temporary, `${JSON.stringify(value, null, 1)}\n`, { flag: "wx", mode: 0o600 })
  await rename(temporary, final)
}

/** Wait until `name` exists in `root` (any entry), the monotonic `deadline` (`performance.now()`) passes or `stop()` says so. */
export async function awaitSignal(root: string, name: string, deadline: number, stop: () => boolean, everyMs = 100) {
  for (;;) {
    if (await entry(path.join(root, name))) return "signal" as const
    if (stop()) return "interrupted" as const
    if (performance.now() >= deadline) return "timeout" as const
    await Bun.sleep(everyMs)
  }
}

export type Acknowledgement = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/**
 * The caller's `done`: a plain file holding exactly the acknowledgement this run asked for. A folder, an empty or partial
 * file, another run's acknowledgement or one that does not say the caller joined its processes and stopped its
 * detached starts is not one. A file that does not parse is read once more after `retryMs` (a write in progress).
 */
export async function acknowledgement(file: string, run: string, fixtureRun: string, retryMs = 500): Promise<Acknowledgement> {
  for (let attempt = 0; ; attempt++) {
    const found = await entry(file)
    if (!found) return { ok: false, reason: "no acknowledgement" }
    if (found.isSymbolicLink() || !found.isFile()) return { ok: false, reason: "the acknowledgement is not a plain file" }
    let value: unknown
    try {
      value = JSON.parse(await readFile(file, "utf8"))
    } catch {
      if (attempt === 0) {
        await Bun.sleep(retryMs)
        continue
      }
      return { ok: false, reason: "the acknowledgement does not parse" }
    }
    const ack = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
    const keys = Object.keys(ack).sort().join(",")
    if (keys !== "detachedStopped,fixtureRun,joined,kind,run" || ack.kind !== doneKind || ack.run !== run || ack.fixtureRun !== fixtureRun)
      return { ok: false, reason: "the acknowledgement is not this run's" }
    if (ack.joined !== true || ack.detachedStopped !== true)
      return { ok: false, reason: "the caller did not acknowledge that its processes are joined and its detached starts stopped" }
    return { ok: true }
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

async function portFree(port: number) {
  try {
    const socket = Bun.serve({ hostname: "127.0.0.1", port, reusePort: false, fetch: () => new Response(null, { status: 404 }) })
    await socket.stop(true)
    return true
  } catch {
    return false
  }
}

export async function hold(file: string, chosen: Limits) {
  const run = await loadRun(file, true)
  if (!holderRun.test(run.run) || process.platform !== "win32" || run.vaultParent === undefined)
    throw new Error("The lease holder runs on Windows, as a lease-holder-<name> run, with an account-folder vault")
  const homes = new Homes(run)
  const root = run.root
  let interrupted = false
  const interrupt = () => {
    interrupted = true
  }
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", interrupt)
  const steps: Record<string, unknown> = {}
  const kept: string[] = []
  let failure: string | undefined
  let held: { readonly carrier: ReturnType<typeof controlled>; readonly cut: Parameters<ReturnType<typeof controlled>["crash"]>[0] } | undefined
  let vaultIdentity: { readonly dev: bigint; readonly ino: bigint } | undefined
  let acknowledged: Acknowledgement = { ok: false, reason: "the run did not reach its acknowledgement" }
  try {
    await writeNew(path.join(run.privateDir, "manifest.json"), { ...run, holder: "lease-holder", limits: chosen, runtime: Bun.version })
    // A plain first start makes A's database, as every CP-115 provision does; then the ordinary stopped helper
    // enrols A in the account-folder vault on N's real ancestor walk.
    const a = await homes.create("FixtureA", run.ports.a, { interlink: { enabled: true } })
    await homes.stop(await homes.start(a))
    const enrolled = await enrolledReference(homes, a, (await peerHelper(homes, a, "enroll")).result)
    // The vault this run made, by identity: the release later removes only this very folder.
    const made = await lstat(run.vault, { bigint: true })
    if (!made.isDirectory() || made.isSymbolicLink()) throw new Error("The enrolled vault is not a plain folder")
    vaultIdentity = { dev: made.dev, ino: made.ino }
    await writeNew(path.join(run.privateDir, "vault-identity.json"), { vault: run.vault, dev: String(made.dev), ino: String(made.ino), at: Date.now() })
    steps.enrolled = { service: sha256(enrolled.service), at: Date.now() }
    // H-LEASE-HANG's holder: an owned enrolled start of A, held (to be killed) at its lease cut, unregistered.
    const carrier = controlled(homes, {
      type: "boot", fixtureAncestry: false, cuts: [{ name: "n.lease.acquired", action: "kill", repeat: "once" }],
    })
    const child = await homes.launch(a, carrier)
    const cut = await carrier.cut("n.lease.acquired", 0, "kill")
    held = { carrier, cut }
    const holder = await liveIncarnation(homes, child)
    if (await entry(a.registration)) throw new Error("The holder registered before its lease cut")
    const records = await leaseRecords(homes)
    if (records.length !== 1 || records[0]!.record.kind !== "service" || records[0]!.record.pid !== holder.pid)
      throw new Error("A's one lease diagnostic does not name the held start")
    // The contender's environment as the ACF launcher shapes it: OPENCODE_TEST_HOME and OPENCODE_CONFIG_DIR absent, XDG
    // and the database inside A, the profile the run's own (`launcherEnv`, as H-NO-TEST-HOME's starts receive it).
    const profile = await homes.launcherProfile()
    const env = launcherEnv(a.env, a.roots.home, profile)
    const problems = launcherShapeProblems(env, { home: a.roots.home, vault: run.vault, profile })
    if (problems.length) throw new Error(`The contender environment is not the launcher's shape: ${problems.join("; ")}`)
    const cli = path.join(run.build, "packages", "cli")
    const index = path.join(cli, "src", "index.ts")
    const heldAt = Date.now()
    const releaseDeadline = performance.now() + chosen.holdSeconds * 1000
    const busy = "INTERLINK_ENROLLED_START_BUSY:"
    await signal(root, signals.held, {
      format: 2,
      kind: "cp115-lease-held",
      run: run.run,
      fixtureRun: run.id,
      at: heldAt,
      harness: run.pin,
      holder: { pid: holder.pid, born: holder.born, lease: records[0]!.record },
      home: {
        root: a.roots.home, data: a.roots.data, state: a.roots.state, config: a.roots.config, cache: a.roots.cache,
        database: a.roots.database, project: a.roots.project, registration: a.registration, reference: a.reference,
        serviceConfig: a.serviceConfig, port: a.port, serviceOutput: path.join(a.roots.data, "log", "service-output.log"),
      },
      vault: run.vault,
      build: run.build,
      cli,
      bun: run.bun,
      channel: run.channel,
      contender: {
        cwd: a.roots.project,
        // Use exactly this environment for a contender (clear the child's, then copy this map); never merge a home layout.
        env,
        unset: ["OPENCODE_TEST_HOME", "OPENCODE_CONFIG_DIR"],
        // The enrolled start itself (the process that exits 75), as CP-115's managed starts run it.
        serve: [run.bun, "--cwd", cli, "--no-env-file", "--no-install", "--define", `OPENCODE_CHANNEL:${JSON.stringify(run.channel)}`,
          index, "serve", "--service"],
        // The daily launcher's `Invoke-OcV2Cli service start` form (no channel define: a source build's channel is local).
        // Its client spawns the service detached and hidden, and exits nonzero carrying the service's tagged line.
        serviceStart: [run.bun, "--cwd", cli, "--no-env-file", "--no-install", index, "service", "start"],
        serviceStop: [run.bun, "--cwd", cli, "--no-env-file", "--no-install", index, "service", "stop"],
        expect: {
          serve: { exit: 75, line: busy, lines: 1 },
          serviceStart: { exit: "nonzero", line: busy, alsoIn: "home.serviceOutput" },
        },
      },
      release: { file: path.join(root, signals.release), by: heldAt + chosen.holdSeconds * 1000 },
      released: path.join(root, signals.released),
      done: {
        file: path.join(root, signals.done),
        write: { kind: doneKind, run: run.run, fixtureRun: run.id, joined: true, detachedStopped: true },
        when: "after joining every process started for A and proving its detached starts stopped; else write nothing",
      },
      result: path.join(root, signals.result),
    })
    console.log(JSON.stringify({ event: "lease-held", file: path.join(root, signals.held) }))
    const asked = await awaitSignal(root, signals.release, releaseDeadline, () => interrupted)
    steps.release = { reason: asked, at: Date.now() }
    // The release: the held start is killed at its cut (H-LEASE-HANG's retry release); its lease is then free of it, though
    // the lease diagnostic still names it (the lock, not the record, decides).
    const killed = await carrier.crash(cut)
    held = undefined
    if (await entry(a.registration)) throw new Error("The killed holder left a registration")
    const releasedAt = Date.now()
    await signal(root, signals.released, {
      format: 2, kind: "cp115-lease-released", run: run.run, at: releasedAt, reason: asked,
      killed: { pid: killed.child.process.pid, exit: killed.exit, signal: killed.signal },
      done: { file: path.join(root, signals.done), by: releasedAt + chosen.teardownSeconds * 1000 },
    })
    console.log(JSON.stringify({ event: "lease-released", reason: asked }))
    if (interrupted) acknowledged = { ok: false, reason: "interrupted before the caller's acknowledgement" }
    else {
      const waited = await awaitSignal(root, signals.done, performance.now() + chosen.teardownSeconds * 1000, () => interrupted)
      steps.done = { reason: waited, at: Date.now() }
      acknowledged = waited === "signal" ? await acknowledgement(path.join(root, signals.done), run.run, run.id)
        : { ok: false, reason: waited === "timeout" ? "no acknowledgement before the teardown timeout" : "interrupted before the caller's acknowledgement" }
    }
    steps.acknowledgement = acknowledged
    if (!acknowledged.ok) kept.push(acknowledged.reason)
    else {
      // Acknowledged: give a stopping start of the caller's a moment to remove its registration and free the port.
      const quiet = performance.now() + 30_000
      while (((await entry(a.registration)) || !(await portFree(a.port))) && performance.now() < quiet) await Bun.sleep(200)
      const registered = Boolean(await entry(a.registration))
      const free = await portFree(a.port)
      steps.quiet = { registered, portFree: free, at: Date.now() }
      if (registered) kept.push("A still has a registration")
      else if (!free) kept.push("A's port is still in use")
    }
  } catch (error) {
    failure = error instanceof Error ? (error.stack ?? error.message) : String(error)
    kept.push("the run failed")
  } finally {
    // This program's own held start, whatever happened: killed at its cut and joined.
    if (held) await held.carrier.crash(held.cut).catch(() => undefined)
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", interrupt)
  }
  const unresolved = await homes.close().catch((error: Error) => [{ pid: 0, reason: error.message }])
  if (unresolved.length) kept.push("teardown left something unresolved")
  let vault: Release
  if (!(await entry(run.vault)) && vaultIdentity === undefined)
    vault = { outcome: "kept", reason: "no vault was made", problems: [], planned: [], removed: [] }
  else if (kept.length || vaultIdentity === undefined)
    vault = { outcome: "kept", reason: `kept for the owner's decision: ${(kept.length ? kept : ["the vault's identity was not recorded"]).join("; ")}`,
      problems: [], planned: [], removed: [] }
  else {
    try {
      const plan = await planAccountVaultRelease(run.vaultParent, run.vault)
      const top = plan.planned.at(-1)
      const same = top !== undefined && top.path === run.vault && top.directory && top.dev === vaultIdentity.dev && top.ino === vaultIdentity.ino
      if (!plan.problems.length && !same)
        vault = { outcome: "kept", reason: "the vault is not the folder made at enrollment", problems: [], planned: [], removed: [] }
      else {
        if (!plan.problems.length)
          await writeNew(path.join(run.results, "vault-release-intent.json"), { at: Date.now(), parent: run.vaultParent, vault: run.vault,
            planned: plan.planned.map((item) => path.relative(plan.parent, item.path)) })
        vault = await applyAccountVaultRelease(plan)
      }
    } catch (error) {
      vault = { outcome: "kept", reason: "error before any effect", problems: [], planned: [], removed: [],
        error: error instanceof Error ? error.message : String(error) }
    }
  }
  await writeNew(path.join(run.results, "vault-release.json"), { at: Date.now(), parent: run.vaultParent, vault: run.vault, ...vault })
  const outcome = {
    format: 2, kind: "cp115-lease-holder-result", run: run.run, fixtureRun: run.id, at: Date.now(), steps,
    failure: failure ?? null, unresolved, vault: { outcome: vault.outcome, ...(vault.outcome === "removed" ? {} : { reason: vault.reason ?? null }) },
  }
  await signal(root, signals.result, outcome).catch(() => writeNew(path.join(run.results, signals.result), outcome))
  console.log(JSON.stringify({ event: "result", failure: failure !== undefined, unresolved: unresolved.length, vault: vault.outcome }))
  return failure === undefined && unresolved.length === 0 && vault.outcome === "removed" ? 0 : 1
}

/** A's registration names: the channel's own, and the older unchanneled one. */
const registrationNames = (channel: string) => [`service-${channel}.json`, "service.json"]

/**
 * The owner's decision on a vault a run kept, carried out by this program through the same plan, never by an agent's
 * own tools. Only for an ended run of this holder whose records say it kept its vault, whose teardown left nothing
 * unresolved, whose A has no registration and a free port, whose vault is in `ACF\interlink\vault-fixtures` under the
 * run's own name and, where the run recorded it, is the very folder made at enrollment. The decision is recorded before
 * anything is planned (once per run: a second call refuses), an intent record precedes the first deletion and a
 * terminal record follows.
 */
export async function releaseKept(runRoot: string, decision: string, free: (port: number) => Promise<boolean> = portFree) {
  if (!decision.trim() || decision.length > 500 || /[\x00-\x1f]/.test(decision))
    throw new Error("--decision must state the owner's decision in one line")
  const root = await canonical(runRoot, "folder")
  const read = async (file: string) => object(JSON.parse(await readFile(await canonical(file, "file"), "utf8")))
  const run = await read(path.join(root, "private", "manifest.json"))
  const { run: name, vault, vaultParent, channel, ports } = run
  if (run.holder !== "lease-holder" || run.root !== root || typeof name !== "string" || !holderRun.test(name) ||
    typeof vaultParent !== "string" || typeof vault !== "string" || vault !== path.join(vaultParent, `cp115-${name}`) ||
    typeof channel !== "string" || !/^[a-z0-9-]+$/.test(channel))
    throw new Error("These are not a lease-holder run's own records")
  const levels = [path.dirname(path.dirname(vaultParent)), path.dirname(vaultParent), vaultParent].map((folder) => path.basename(folder))
  if (!levels.every((level, index) => sameStoredName(level, accountFixtureNames[index])))
    throw new Error("The run's vault is not in ACF\\interlink\\vault-fixtures")
  if (!(await entry(path.join(root, signals.result))) && !(await entry(path.join(root, "results", signals.result))))
    throw new Error("The run has not ended: it wrote no result")
  if ((await read(path.join(root, "results", "vault-release.json"))).outcome !== "kept") throw new Error("The run did not keep its vault")
  const unresolved = (await read(path.join(root, "private", "cleanup.json"))).unresolved
  if (!Array.isArray(unresolved) || unresolved.length) throw new Error("The run's teardown left something unresolved")
  const state = homeRoots(root, "FixtureA").state
  for (const file of registrationNames(channel)) if (await entry(path.join(state, file))) throw new Error("A has a registration")
  const port = object(ports).a
  if (typeof port !== "number" || !(await free(port))) throw new Error("A's port is in use")
  const identityFile = path.join(root, "private", "vault-identity.json")
  const identity = (await entry(identityFile)) ? await read(identityFile) : undefined
  await writeNew(path.join(root, "results", "vault-release-kept-decision.json"), { at: Date.now(), decision,
    session: process.env.OPENCODE_SESSION_ID ?? null, identity: identity ? "recorded at enrollment" : "not recorded by this run" })
  const plan = await planAccountVaultRelease(vaultParent, vault)
  const top = plan.planned.at(-1)
  let release: Release
  if (!plan.problems.length && identity &&
    !(top && top.path === vault && top.directory && String(top.dev) === identity.dev && String(top.ino) === identity.ino))
    release = { outcome: "kept", reason: "the vault is not the folder made at enrollment", problems: [], planned: [], removed: [] }
  else {
    if (!plan.problems.length)
      await writeNew(path.join(root, "results", "vault-release-kept-intent.json"), { at: Date.now(), parent: vaultParent, vault,
        planned: plan.planned.map((item) => path.relative(plan.parent, item.path)) })
    release = await applyAccountVaultRelease(plan)
  }
  await writeNew(path.join(root, "results", "vault-release-kept.json"), { at: Date.now(), parent: vaultParent, vault, ...release })
  console.log(JSON.stringify({ event: "release-kept", vault: release.outcome, ...(release.reason ? { reason: release.reason } : {}) }))
  return release.outcome === "removed" ? 0 : 1
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args[0] === "--release-kept") {
    if (process.platform !== "win32" || args.length !== 4 || args[2] !== "--decision" || !path.isAbsolute(args[1]!))
      throw new Error("Usage (Windows): --release-kept <run root> --decision <the owner's decision>")
    process.exitCode = await releaseKept(args[1]!, args[3]!)
  } else {
    const [file, ...rest] = args
    if (!file || !path.isAbsolute(file)) throw new Error("Expected an explicit private Fixture<run>-input.json manifest")
    process.exitCode = await hold(file, parseLimits(rest))
  }
}
