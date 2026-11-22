import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import type { ControlPlan, CutEvent } from "../../../../../cli/script/interlink-homes-controls"
import { readBirth, sameBirth } from "../../../../../cli/test/fixture/owned-process"
import { isServiceID } from "../../../../src/acf/interlink/network/format"
import { cliArgv, helperArgs, Homes, type Home, type Launch, type Owned, until } from "./home"
import { absolute, allocate, canonical, entry, object, parseInput, type Run } from "./manifest"
import { type OwnedCredential, type Receipt } from "./report"

export function workerObservations(events: readonly Record<string, unknown>[]) {
  // These are wait-boundary cuts and successful provider returns, not every scan or every validity attempt.
  const counts = { scanWaits: 0, validityReturns: 0 }
  for (const event of events) {
    if (event.type !== "cut" || event.action !== "observe") continue
    if (event.name === "k.worker.after-scan") counts.scanWaits++
    if (event.name === "n.store.validity-return") counts.validityReturns++
  }
  return counts
}

export async function liveIncarnation(homes: Homes, child: Owned) {
  const expected = child.birth
  const current = expected && (await readBirth(expected.pid, homes.run.systemRoot))
  if (
    !expected ||
    !current ||
    !sameBirth(expected, current) ||
    child.process.exitCode !== null ||
    child.process.signalCode !== null
  )
    throw new Error("The original managed fixture process is not still running")
  return { pid: current.pid, born: current.born, at: Date.now() }
}

export function controlled(homes: Homes, plan: ControlPlan) {
  const { run } = homes
  const script = path.join(run.build, "packages", "cli", "script", "interlink-homes-child.ts")
  const argv = [
    run.bun,
    "test",
    "--cwd",
    path.dirname(path.dirname(script)),
    "--no-env-file",
    "--no-install",
    "--define",
    `OPENCODE_CHANNEL:${JSON.stringify(run.channel)}`,
    script,
  ]
  const events: Record<string, unknown>[] = []
  const acted = new Set<number>()
  let created: Owned | undefined
  const wait = <T>(find: () => T | undefined, description: string) =>
    until(
      async () => {
        const value = find()
        if (value !== undefined) return value
        const child = created?.process
        if (child && (child.exitCode !== null || child.signalCode !== null))
          throw new Error(`Fixture child exited before ${description}`)
      },
      30_000,
      description,
    )
  function assertAction(cut: CutEvent, action: "hold" | "kill") {
    if (!created || cut.action !== action || !events.includes(cut) || acted.has(cut.sequence))
      throw new Error(`No unconsumed ${action} at that cut of this owned child`)
    acted.add(cut.sequence)
    return created
  }
  const launch: Launch = {
    entry: script,
    argv,
    ipc(message: unknown, subprocess: Bun.Subprocess) {
      if (!message || typeof message !== "object" || Array.isArray(message)) return
      const event = object(message)
      events.push(event)
      if (subprocess === created?.process && event.type === "helper-result")
        subprocess.send({ type: "received-helper-result" })
    },
    async begin(child) {
      if (created) throw new Error("This fixture launch can be used only once")
      created = child
      await until(
        async () => {
          if (child.process.exitCode !== null || child.process.signalCode !== null)
            throw new Error("Fixture child exited before taking its plan")
          return events.find((event) => event.type === "ready")
        },
        20_000,
        "owned fixture child ready for plan",
      )
      child.process.send(plan)
    },
  }
  return {
    ...launch,
    events,
    cut(name: string, from = 0) {
      return wait(
        () =>
          events.find((event, index) => index >= from && event.type === "cut" && event.name === name) as
            | CutEvent
            | undefined,
        name,
      )
    },
    resume(cut: CutEvent) {
      assertAction(cut, "hold").process.send({ type: "resume", sequence: cut.sequence })
    },
    async crash(cut: CutEvent) {
      const child = assertAction(cut, "kill")
      await homes.stop(child, "crash")
      const exit = await child.process.exited
      const signal = child.process.signalCode
      if (!child.intendedCrash || (exit === 0 && signal === null))
        throw new Error("Fixture exited before the owned kill could be proved")
      return { cut, child, exit, signal }
    },
    async helperResult() {
      const event = await wait(() => events.find((event) => event.type === "helper-result"), "helper completion")
      return object(event.result)
    },
  }
}

/** The test cannot call the stopped-home helper until the matching home is stopped. */
export async function peerHelper(
  homes: Homes,
  home: Home,
  action: "enroll" | "retire" | "inspect",
  options?: { fixtureAncestry?: boolean; grant?: string },
) {
  const run = homes.run
  const args = helperArgs(run, home, action, options?.grant)
  if (options?.fixtureAncestry) {
    const fixture = controlled(homes, { type: "helper", fixtureAncestry: true, args })
    const child = await homes.helper(home, fixture)
    if (!fixture.events.some((event) => event.type === "fixture-ancestry"))
      throw new Error("Instrumented helper did not acknowledge the existing Windows fixture wrapper")
    return { ...child, result: child.code === 0 ? await fixture.helperResult() : undefined }
  }
  const script = "script/interlink-peer.ts"
  const child = await homes.helper(home, {
    argv: cliArgv(run, script, args),
    entry: path.join(run.build, "packages", "cli", script),
  })
  return { ...child, result: child.code === 0 ? object(JSON.parse(child.stdout)) : undefined }
}

export async function enrolledReference(homes: Homes, home: Home, result: unknown) {
  const reply = object(result)
  const ref = object(reply.reference)
  if (
    reply.type !== "enrolled" ||
    reply.reused !== false ||
    !isServiceID(ref.serviceID) ||
    typeof ref.homeGrantID !== "string" ||
    !/^grt_[A-Za-z0-9_-]{22}$/.test(ref.homeGrantID) ||
    typeof ref.homeRoot !== "string" ||
    path.relative(home.roots.home, ref.homeRoot) !== "" ||
    typeof ref.vault !== "string" ||
    path.relative(homes.run.vault, ref.vault) !== ""
  )
    throw new Error("Stopped helper did not return a fresh exact fixture reference")
  const stored = object(JSON.parse(await readFile(await canonical(home.reference, "file"), "utf8")))
  if (
    stored.serviceID !== ref.serviceID ||
    stored.homeGrantID !== ref.homeGrantID ||
    stored.bindingID !== ref.bindingID ||
    stored.homeRoot !== ref.homeRoot ||
    stored.vault !== ref.vault
  )
    throw new Error("Helper answer does not match the actual reference")
  return { home, service: ref.serviceID, grant: ref.homeGrantID }
}

// N stores these owned PKCS#8 keys in the private vault. Scan only those generated for this run, never another vault.
export async function vaultCredentials(run: Run): Promise<OwnedCredential[]> {
  if (!(await entry(run.vault))) return []
  const vault = await canonical(run.vault, "folder")
  const keys = path.join(vault, "keys")
  if (!(await entry(keys))) return []
  await canonical(keys, "folder")
  return Promise.all(
    (await readdir(keys)).map(async (name): Promise<OwnedCredential> => {
      if (!/^[a-zA-Z0-9_-]+\.pk8$/.test(name)) throw new Error("Unexpected fixture credential name")
      return { kind: "private-key", bytes: await readFile(await canonical(path.join(keys, name), "file")) }
    }),
  )
}

export const pilotCase = { id: "Fixture-Pilot", lane: "ordinary" } as const

export async function pilot(homes: Homes): Promise<Receipt> {
  const run = homes.run
  const home = await homes.create("FixtureA", run.ports.a, {})
  const child = await homes.start(home)
  if (await entry(home.reference)) throw new Error("Plain pilot unexpectedly has an enrollment reference")
  const memory = await readBirth(child.process.pid, run.systemRoot)
  const controller = await readBirth(process.pid, run.systemRoot)
  if (!memory?.privateBytes || !controller?.privateBytes) throw new Error("One-home memory observation unavailable")
  const peaks =
    memory.privatePeakBytes && controller.privatePeakBytes
      ? {
          servicePeakBytes: memory.privatePeakBytes,
          controllerPeakBytes: controller.privatePeakBytes,
          sumOfPeaksBytes: memory.privatePeakBytes + controller.privatePeakBytes,
        }
      : undefined
  if (process.platform === "win32" && !peaks) throw new Error("Windows peak-commit observation unavailable")
  await homes.stop(child)
  return {
    ...pilotCase,
    result: "passed",
    observation: "A never-enrolled CLI child registered and answered its authenticated native ready probe",
    control: "Exact owned PID/birth, isolated tmp, enrollment reference absent, and graceful process exit",
    facts: {
      serviceBytesAtReady: memory.privateBytes,
      controllerBytesAtReady: controller.privateBytes,
      ...peaks,
      measure:
        process.platform === "win32"
          ? "Win32_Process PeakPageFileUsage per process through readiness; the sum is not a coincident peak"
          : "anonymous data+stack virtual-size proxy, not a peak",
    },
  }
}

export async function loadRun(file: string) {
  const filename = absolute(file)
  for (const name of Object.keys(process.env)) {
    if (/^(http|https|all)_proxy$/i.test(name) && process.env[name])
      throw new Error("The fixture controller must not inherit an outbound proxy")
  }
  if (!/^Fixture[A-Za-z0-9-]+-input\.json$/.test(path.basename(filename)))
    throw new Error("Supply an explicit Fixture*-input.json manifest beside the owned fixture parent marker")
  const parent = await canonical(path.dirname(filename), "folder")
  const marker = object(JSON.parse(await readFile(await canonical(path.join(parent, "owner.json"), "file"), "utf8")))
  if (marker.purpose !== "CP-115 two-homes harness" || marker.credentials !== true)
    throw new Error("Manifest is not in a marked fixture parent")
  const input = parseInput(JSON.parse(await readFile(await canonical(filename, "file"), "utf8")))
  if (path.relative(parent, input.parent) !== "") throw new Error("Manifest must name its own marked parent")
  const checkout = await canonical(path.resolve(import.meta.dir, "../../../../../.."), "folder")
  if (path.relative(checkout, input.build) !== "")
    throw new Error("Run the controller from the declared prepared checkout")
  return allocate(input)
}
