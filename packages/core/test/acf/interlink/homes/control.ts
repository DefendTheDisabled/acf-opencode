import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import type { ClockStamp, ControlPlan, CutEvent, CutInstruction, LagWindow } from "../../../../../cli/script/interlink-homes-controls"
import type { AddressPlan, AddressReceipt } from "../../../../../server/test/fixture/interlink-homes-address"
import type { ProfileEndReceipt } from "../../../../../server/test/fixture/interlink-homes-profile-end"
import { readBirth, sameBirth } from "../../../../../cli/test/fixture/owned-process"
import { isServiceID } from "../../../../src/acf/interlink/network/format"
import {
  type Allowance, cliArgv, escapeArgs, helperArgs, type HelperAction, Homes, type Home, type Launch, type Operands, type Owned,
  type RootFlag, rootOf, until, type VariantFlag,
} from "./home"
import { absolute, allocate, canonical, entry, object, parseInput, type Run } from "./manifest"
import { accountIdentityProblem, type HelperRefusal, type RegistryPresence } from "./n-operands"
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

/** `zone`: the child's own time zone at the beacon, when it reported one. */
export type ClockBeacon = ClockStamp & { readonly cursor: number; readonly cutSequence: number; readonly zone?: string }

/** `shape`: a boot carrier started in the ACF launcher's environment shape (CP-ocp-114 §14.21 H-NO-TEST-HOME). */
export function controlled(homes: Homes, plan: ControlPlan, options?: { readonly shape?: "launcher" }) {
  const { run } = homes
  // An account-folder vault's run is the ordinary lane's proof: no child of it may stub N's ancestor walk.
  if (run.vaultParent !== undefined && plan.fixtureAncestry) throw new Error("The ordinary custody run takes no fixture ancestry")
  if (options?.shape !== undefined && plan.type !== "boot") throw new Error("Only a boot carrier takes the launcher's shape")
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
  let sender: Bun.Subprocess | undefined
  let created: Owned | undefined
  let armRequest = 0
  let clockRequest = 0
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
  const registry = async (type: "registry-held" | "registry-released" | "registry-probe") => {
    if (plan.type !== "registry-guard") throw new Error("Not the registry guard child")
    const result = await wait(() => events.find((event) => event.type === type), type)
    if (plan.fixtureAncestry && !events.some((event) => event.type === "fixture-ancestry"))
      throw new Error("Registry child did not acknowledge the Windows fixture ancestry wrapper")
    return result
  }
  const lease = async (type: "home-lease-held" | "home-lease-released" | "home-lease-probe") => {
    if (plan.type !== "home-lease") throw new Error("Not the home lease child")
    const result = await wait(() => events.find((event) => event.type === type), type)
    if (plan.fixtureAncestry && !events.some((event) => event.type === "fixture-ancestry"))
      throw new Error("Lease child did not acknowledge the Windows fixture ancestry wrapper")
    return result
  }
  const launch: Launch = {
    entry: script,
    argv,
    // A helper plan's arguments are its operands: `Homes` binds them before the child can exist.
    ...(plan.type === "helper" ? { operands: { args: plan.args, allow: [] } } : {}),
    ...(options?.shape ? { shape: options.shape } : {}),
    ipc(message: unknown, subprocess: Bun.Subprocess) {
      if (subprocess !== (created?.process ?? sender ?? subprocess)) return
      sender ??= subprocess
      if (!message || typeof message !== "object" || Array.isArray(message)) return
      const event = object(message)
      events.push(event)
      if (subprocess === created?.process) {
        if ((event.type === "helper-result" || event.type === "helper-refused") && plan.type === "helper")
          subprocess.send({ type: `received-${event.type}` })
        if ((event.type === "registry-released" || event.type === "registry-probe") && plan.type === "registry-guard")
          subprocess.send({ type: "received-registry-result" })
        if ((event.type === "home-lease-released" || event.type === "home-lease-probe") && plan.type === "home-lease")
          subprocess.send({ type: "received-home-lease-result" })
        if (event.type === "fixture-address-result" && plan.type === "fixture-address")
          subprocess.send({ type: "received-fixture-address" })
        if (event.type === "profile-end-result" && plan.type === "profile-end")
          subprocess.send({ type: "received-profile-end" })
        if (event.type === "boot-returned" && plan.type === "boot" && plan.returnFence === true)
          subprocess.send({ type: "received-boot-returned" })
      }
    },
    async begin(child, admit) {
      if (created || (sender && sender !== child.process)) throw new Error("This fixture launch can be used only once")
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
      // No await between the teardown check and the delivery: a plan never reaches a child after close() began.
      admit()
      child.process.send(plan)
    },
  }
  return {
    ...launch,
    events,
    registry,
    lease,
    cut(name: string, from = 0, action?: CutEvent["action"]) {
      return wait(
        () =>
          events.find((event, index) => index >= from && event.type === "cut" && event.name === name &&
            (action === undefined || event.action === action)) as
            | CutEvent
            | undefined,
        name,
      )
    },
    async arm(instruction: CutInstruction) {
      if (!created || plan.type !== "boot") throw new Error("No owned carrier to arm")
      const child = created
      await liveIncarnation(homes, child)
      const sequence = ++armRequest
      const cursor = events.length
      child.process.send({ type: "arm-cut", sequence, instruction })
      const observed = await wait(() => events.find((event, index) => index >= cursor && event.sequence === sequence &&
        (event.type === "arm-cut-accepted" || event.type === "arm-cut-refused")), "owned cut arm acknowledgement")
      const echoed = observed.type === "arm-cut-accepted" ? object(observed.instruction) : undefined
      if (!echoed || echoed.name !== instruction.name || echoed.action !== instruction.action || echoed.repeat !== instruction.repeat)
        throw new Error("Owned child did not acknowledge the exact requested arm")
      return cursor
    },
    async clockBeacon(): Promise<ClockBeacon> {
      const child = created
      if (!child?.birth || child.process.exitCode !== null || child.process.signalCode !== null || plan.type !== "boot")
        throw new Error("Clock beacon requires this owned live boot")
      // The IPC stream is bound to the creation-witnessed subprocess, not a PID lookup. A CIM query here
      // would add an unrelated delay between the controller and child's fences on Windows.
      const sequence = ++clockRequest
      const cursor = events.length
      child.process.send({ type: "clock-beacon", sequence })
      return wait(() => {
        const index = events.findIndex((event, i) => i >= cursor && event.type === "clock-beacon" && event.sequence === sequence)
        if (index < 0) return
        const event = events[index]!
        const sample = readClock(event)
        const cutSequence = sequenceNumber(event.cutSequence)
        return { ...sample, cursor: index, cutSequence, ...(typeof event.zone === "string" ? { zone: event.zone } : {}) }
      }, "owned fixture child clock beacon")
    },
    /**
     * A boot planned with `returnFence`: the run's terminal fence once delivered (its child-clock stamp, the cut count it
     * had emitted, how the run ended and the exit code set by then), or undefined if it never arrived. Read after exit.
     */
    returned() {
      if (plan.type !== "boot" || plan.returnFence !== true) throw new Error("This boot planned no return fence")
      const fences = events.flatMap((event, index) => (event.type === "boot-returned" ? [index] : []))
      if (fences.length > 1) throw new Error("More than one return fence")
      if (!fences.length) return undefined
      const event = events[fences[0]!]!
      if (event.outcome !== "returned" && event.outcome !== "threw") throw new Error("Malformed return fence outcome")
      if (event.exitCode !== null && !Number.isSafeInteger(event.exitCode)) throw new Error("Malformed return fence exit code")
      return { ...readClock(event), cursor: fences[0]!, cutSequence: sequenceNumber(event.cutSequence),
        outcome: event.outcome, exitCode: event.exitCode as number | null }
    },
    /** H2c: close and read the child's one lag window (see `lagSampler`). Only a boot planned with `lagWindow`. */
    async lagWindow(): Promise<LagWindow & ClockStamp> {
      const child = created
      if (!child?.birth || child.process.exitCode !== null || child.process.signalCode !== null ||
        plan.type !== "boot" || plan.lagWindow !== true || events.some((event) => event.type === "lag-window"))
        throw new Error("Lag window requires this owned live boot, planned with it, read once")
      child.process.send({ type: "lag-window", sequence: 1 })
      const event = await wait(() => events.find((value) => value.type === "lag-window" && value.sequence === 1),
        "owned fixture child lag window")
      const window = object(event.window)
      const numbers = ["maxGapMs", "ticks", "intervalMs", "fromMono", "toMono"].map((key) => window[key])
      if (!numbers.every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0))
        throw new Error("Malformed fixture lag window")
      const [maxGapMs, ticks, intervalMs, fromMono, toMono] = numbers as number[]
      return { maxGapMs: maxGapMs!, ticks: ticks!, intervalMs: intervalMs!, fromMono: fromMono!, toMono: toMono!, ...readClock(event) }
    },
    resume(cut: CutEvent) {
      assertAction(cut, "hold").process.send({ type: "resume", sequence: cut.sequence })
    },
    /**
     * Resume a held cut and return the child's release fence: its acknowledgement, sent on the same IPC stream just
     * before it lets the held work continue, with the cut sequence it had emitted by then.
     */
    async resumeFenced(cut: CutEvent): Promise<ClockBeacon> {
      const cursor = events.length
      assertAction(cut, "hold").process.send({ type: "resume", sequence: cut.sequence })
      return wait(() => {
        const index = events.findIndex((event, i) => i >= cursor && (event.type === "resumed" || event.type === "resume-refused") &&
          event.sequence === cut.sequence)
        if (index < 0) return
        if (events[index]!.type === "resume-refused") throw new Error("The child had no registered hold for this release")
        const event = events[index]!
        return { ...readClock(event), cursor: index, cutSequence: sequenceNumber(event.cutSequence) }
      }, "owned fixture child release fence")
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
    async closeListener(open: CutEvent) {
      const child = created
      if (!child || plan.type !== "boot" || plan.listenerFault !== true ||
          open.name !== "n.listener.after-open" || open.action !== "observe" || !events.includes(open) || acted.has(open.sequence))
        throw new Error("No unconsumed issued listener from that exact owned child")
      const birth = await liveIncarnation(homes, child)
      if (acted.has(open.sequence)) throw new Error("Listener close was already requested")
      acted.add(open.sequence)
      child.process.send({ type: "close-listener", sequence: open.sequence })
      const received = await wait(() => {
        const event = events.find((value) => value.sequence === open.sequence &&
          (value.type === "listener-closed" || value.type === "listener-close-failed" ||
            value.type === "listener-capture-failed" || value.type === "listener-close-refused"))
        if (event && event.type !== "listener-closed") throw new Error("Owned listener close did not occur")
        return event
      }, "owned peer listener close event")
      const requested = events.find((value) => value.type === "listener-close-requested" && value.sequence === open.sequence)
      const at = receiptTime(requested?.at)
      const closedAt = receiptTime(received.at)
      const openSessions = requested?.openSessions
      if (typeof openSessions !== "number" || !Number.isSafeInteger(openSessions) || openSessions < 0 ||
          openSessions !== received.openSessions || closedAt < at)
        throw new Error("Owned listener close receipt is inconsistent")
      await liveIncarnation(homes, child)
      return { pid: birth.pid, born: birth.born, at, closedAt, openSessions }
    },
    async helperResult() {
      const event = await wait(() => events.find((event) => event.type === "helper-result"), "helper completion")
      return object(event.result)
    },
    /**
     * The helper's structured refusal, if it threw. The child awaits the controller's acknowledgement before it fails,
     * so once it has exited the event is either here or was never sent.
     */
    helperRefusal(): HelperRefusal | undefined {
      const event = events.find((event) => event.type === "helper-refused")
      if (!event) return undefined
      const refusal = object(event.refusal)
      if (typeof refusal.operator !== "boolean" || typeof refusal.message !== "string")
        throw new Error("The helper's refusal report is malformed")
      return { operator: refusal.operator, message: refusal.message }
    },
    async addressResult() {
      if (plan.type !== "fixture-address") throw new Error("Not a commissioned fixture address child")
      const event = await wait(() => events.find((entry) => entry.type === "fixture-address-result"), "signed fixture address receipt")
      if (!created?.birth || (plan.fixtureAncestry && !events.some((entry) => entry.type === "fixture-ancestry")))
        throw new Error("Signed fixture address receipt lacks its witnessed child or ancestry lane")
      const receipt = object(event.result)
      if (receipt.step !== plan.action.step) throw new Error("Fixture address receipt names a different operation")
      return { ...receipt as AddressReceipt, pid: created.birth.pid, born: created.birth.born }
    },
    async profileEndResult() {
      if (plan.type !== "profile-end") throw new Error("Not a commissioned profile-end child")
      const event = await wait(() => events.find((entry) => entry.type === "profile-end-result"), "profile-end receipt")
      if (!created?.birth || (plan.fixtureAncestry && !events.some((entry) => entry.type === "fixture-ancestry")))
        throw new Error("Profile-end receipt lacks its witnessed child or ancestry lane")
      return { ...object(event.result) as ProfileEndReceipt, pid: created.birth.pid, born: created.birth.born }
    },
  }
}

function receiptTime(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error("Missing fixture receipt time")
  return value
}

const sequenceNumber = (value: unknown) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Missing fixture cut sequence")
  return value
}

function readClock(event: Readonly<Record<string, unknown>>): ClockStamp {
  return { at: receiptTime(event.at), mono: receiptTime(event.mono) }
}

/** Both fences and all cuts are from the same child IPC stream; a gap is not a quiet window. */
export function windowCuts(events: readonly Record<string, unknown>[], first: ClockBeacon, end: ClockBeacon) {
  if (first.cursor >= end.cursor || first.mono > end.mono || first.cutSequence > end.cutSequence)
    throw new Error("Fixture clock fences are not ordered")
  const cuts = events.slice(first.cursor + 1, end.cursor).filter((event) => event.type === "cut")
  if (cuts.length !== end.cutSequence - first.cutSequence) throw new Error("Fixture cut stream is incomplete")
  let mono = first.mono
  return cuts.map((cut, index): CutEvent => {
    const stamp = readClock(cut)
    const { sequence, name, action, listenerPort } = cut
    if (sequence !== first.cutSequence + index + 1 || stamp.mono < mono || stamp.mono > end.mono ||
        typeof name !== "string" || !/^(k|n|il)\.[a-z][a-z0-9.-]*$/.test(name) ||
        (action !== "observe" && action !== "hold" && action !== "fail" && action !== "interrupt" && action !== "kill") ||
        (listenerPort !== undefined && (typeof listenerPort !== "number" || !Number.isInteger(listenerPort) || listenerPort < 1 || listenerPort > 65535)))
      throw new Error("Fixture cut stream is not in child emission order")
    mono = stamp.mono
    return { type: "cut", sequence, name, action, ...stamp, ...(listenerPort === undefined ? {} : { listenerPort }) }
  })
}

/** The supplied window is already fenced by this child's own sequence; wall time cannot move a hit in or out. */
export function countedCuts(events: readonly CutEvent[], cut: string) {
  const hits = events.filter((event) => event.name === cut)
  const recent = hits.at(-1)
  return { hits, last: recent?.at ?? null, lastMono: recent?.mono ?? null }
}

/** Real nonblocking registry contention control; Busy differs from a failed or unavailable read. */
export async function probeRegistry(homes: Homes, anchor: Owned, fixtureAncestry: boolean) {
  const launch = controlled(homes, { type: "registry-guard", mode: "probe", fixtureAncestry })
  const child = await homes.auxiliary(anchor, launch)
  const observed = await launch.registry("registry-probe")
  await homes.joinAuxiliary(child)
  if (observed.result !== "available" && observed.result !== "busy") throw new Error("No real registry probe result")
  return { result: observed.result, at: receiptTime(observed.at) }
}

/** Hold until the plan's explicit release. A child timeout/disconnect releases but cannot produce a passing receipt. */
export async function holdRegistry(homes: Homes, anchor: Owned, fixtureAncestry: boolean, maxHoldMs: number) {
  const launch = controlled(homes, { type: "registry-guard", mode: "hold", fixtureAncestry, maxHoldMs })
  const child = await homes.auxiliary(anchor, launch)
  return guardHold(homes, launch, child)
}

async function guardHold(homes: Homes, launch: ReturnType<typeof controlled>, child: Owned) {
  const heldAt = receiptTime((await launch.registry("registry-held")).at)
  const identity = await liveIncarnation(homes, child)
  let released: Promise<{ heldAt: number; releasedAt: number; pid: number; born: string }> | undefined
  const release = async () => {
    await liveIncarnation(homes, child)
    child.process.send({ type: "release-registry-guard" })
    const event = await launch.registry("registry-released")
    await homes.joinAuxiliary(child)
    const releasedAt = receiptTime(event.at)
    if (event.heldAt !== heldAt || releasedAt < heldAt) throw new Error("Registry hold and release are not from one window")
    return { heldAt, releasedAt, pid: identity.pid, born: identity.born }
  }
  return { heldAt, pid: identity.pid, born: identity.born, release: () => released ??= release() }
}

/**
 * CP-ocp-114 §14.21 H-NO-TEST-HOME: whether `target`'s exact lease is held now, read by a distinct owned child: an
 * auxiliary of a live, bound anchor, or with every home stopped a stopped auxiliary on `anchor`'s roots. The probe opens
 * only the existing lease lock, nonblocking, and lets it go; it creates and describes nothing.
 */
export async function probeLease(homes: Homes, anchor: Owned | Home, target: Home, fixtureAncestry: boolean) {
  const named = homes.leaseTarget("process" in anchor ? anchor.home : anchor, target)
  const launch = controlled(homes, { type: "home-lease", mode: "probe", target: named, fixtureAncestry })
  const child = "process" in anchor ? await homes.auxiliary(anchor, launch) : await homes.stoppedAuxiliary(anchor, launch)
  const observed = await launch.lease("home-lease-probe")
  await homes.joinAuxiliary(child)
  if (observed.result !== "held" && observed.result !== "free") throw new Error("No real home lease probe result")
  return { result: observed.result, at: receiptTime(observed.at), pid: child.process.pid }
}

/**
 * With every home stopped, a distinct owned child on `anchor`'s roots takes `target`'s exact lease as a stopped-home
 * helper does (its holder diagnostic written) and, with `guard`, the vault's registry guard, until `release` or
 * `maxHoldMs`. Its holder record is the child's own report; the controller checks it names this very child.
 */
export async function holdLease(homes: Homes, anchor: Home, target: Home, fixtureAncestry: boolean, guard: boolean, maxHoldMs: number) {
  const named = homes.leaseTarget(anchor, target)
  const launch = controlled(homes, { type: "home-lease", mode: "hold", target: named, fixtureAncestry, guard, maxHoldMs })
  const child = await homes.stoppedAuxiliary(anchor, launch)
  const held = await launch.lease("home-lease-held")
  const heldAt = receiptTime(held.at)
  const holder = object(held.holder)
  const identity = await liveIncarnation(homes, child)
  if (holder.kind !== "helper" || holder.pid !== child.process.pid || held.guard !== guard)
    throw new Error("The lease holder's report does not name this owned child as a helper with the asked guard")
  let released: Promise<{ heldAt: number; releasedAt: number }> | undefined
  const release = async () => {
    await liveIncarnation(homes, child)
    child.process.send({ type: "release-home-lease" })
    const event = await launch.lease("home-lease-released")
    await homes.joinAuxiliary(child)
    const releasedAt = receiptTime(event.at)
    if (event.heldAt !== heldAt || releasedAt < heldAt) throw new Error("Lease hold and release are not from one window")
    return { heldAt, releasedAt }
  }
  return { heldAt, holder, pid: identity.pid, born: identity.born, child, release: () => released ??= release() }
}

type HelperOptions = {
  fixtureAncestry?: boolean
  grant?: string
  /** N's H-HELPER-TARGET: the helper runs in `home`'s environment but names this other fixture home's operands. */
  target?: Home
  /** A confusable fixture channel operand (the `channel` allowance). */
  channel?: string
  /** One root of another fixture home in place of the target's own, for N's containment refusal. */
  foreign?: { readonly flag: RootFlag; readonly from: Home }
  /** The target is a home this controller is running: a running-target refusal row's deliberate aim. */
  live?: true
  /** Other spellings or folders inside the target home in place of its own folder roots (N's native-folder rows). */
  variant?: Partial<Record<VariantFlag, string>>
}

/** Replace the value after each named flag. */
const replaced = (args: readonly string[], values: Partial<Record<string, string>>) =>
  args.map((item, at) => (at > 0 && values[args[at - 1]!] !== undefined ? values[args[at - 1]!]! : item))

/** The stopped-home helper's operands for `home`'s own target or `options.target`, with each allowance they need. */
export function helperOperands(run: Run, home: Home, action: HelperAction, options?: HelperOptions): Operands {
  const plain = helperArgs(run, options?.target ?? home, action, options?.grant, options?.channel)
  const foreign = options?.foreign
  const variant = options?.variant ?? {}
  const args = replaced(plain, { ...(foreign ? { [foreign.flag]: rootOf(foreign.from, foreign.flag) } : {}), ...variant })
  const allow: Allowance[] = [
    ...(foreign ? [{ type: "foreign-root" as const, flag: foreign.flag, from: foreign.from }] : []),
    ...Object.entries(variant).map(([flag, value]) => ({ type: "root-variant" as const, flag: flag as VariantFlag, value: value! })),
    ...(options?.channel !== undefined && options.channel !== run.channel ? [{ type: "channel" as const, channel: options.channel }] : []),
    ...(options?.live ? [{ type: "live-target" as const }] : []),
  ]
  return { args, allow }
}

type Exited = { readonly code: number; readonly stdout: string }

/**
 * One stopped-home helper's launch in `home`'s environment, and how to read its answer once it exits: through the
 * Windows fixture-ancestry child, or the real CLI entry `cli/script/interlink-peer.ts`. Nothing is spawned here; `Homes`
 * binds the operands before it spawns either.
 */
export function helperLaunch(homes: Homes, home: Home, action: HelperAction, options?: HelperOptions) {
  const operands = helperOperands(homes.run, home, action, options)
  if (options?.fixtureAncestry) {
    if (operands.allow.length) throw new Error("The fixture child runs only exact fixture operands")
    const target = options.target && options.target !== home ? { target: options.target.name } : {}
    const fixture = controlled(homes, { type: "helper", fixtureAncestry: true, args: [...operands.args], ...target })
    return {
      launch: fixture as Launch,
      async answer(child: Exited) {
        if (!fixture.events.some((event) => event.type === "fixture-ancestry"))
          throw new Error("Instrumented helper did not acknowledge the existing Windows fixture wrapper")
        return child.code === 0 ? await fixture.helperResult() : undefined
      },
      /** The child's structured refusal (instrumented only; the ordinary lane's is its exact stderr line). */
      refusal: (child: Exited) => (child.code === 0 ? undefined : fixture.helperRefusal()),
    }
  }
  return ordinaryLaunch(homes.run, operands)
}

function ordinaryLaunch(run: Run, operands: Operands) {
  const script = "script/interlink-peer.ts"
  const launch: Launch = { argv: cliArgv(run, script, operands.args), entry: path.join(run.build, "packages", "cli", script), operands }
  return {
    launch,
    answer: async (child: Exited) => (child.code === 0 ? object(JSON.parse(child.stdout)) : undefined),
    refusal: (_child: Exited): HelperRefusal | undefined => undefined,
  }
}

/** Whether the run's vault holds `registry.json` now: absent (none, the vault folder included) or a regular file. */
export async function registryPresence(run: Run): Promise<RegistryPresence> {
  const found = await entry(path.join(run.vault, "registry.json"))
  if (found === undefined) return "absent"
  if (!found.isFile()) throw new Error("The vault's registry name is not a regular file")
  return "present"
}

/**
 * The test cannot call the stopped-home helper until the matching (caller's) home is stopped. An enroll that succeeds
 * must say whether it created the account's identity exactly as the registry's presence just before it makes it (N5,
 * `accountIdentityProblem`); helpers run one at a time here, so nothing else enrolls between the read and the helper.
 */
export async function peerHelper(homes: Homes, home: Home, action: HelperAction, options?: HelperOptions) {
  const { launch, answer } = helperLaunch(homes, home, action, options)
  const registry = action === "enroll" ? await registryPresence(homes.run) : undefined
  const child = await homes.helper(home, launch)
  const result = await answer(child)
  if (registry !== undefined && child.code === 0) {
    const problem = accountIdentityProblem(result, registry)
    if (problem) throw new Error(problem)
  }
  return { ...child, result, ...(registry === undefined ? {} : { registry }) }
}

type EscapeOptions = {
  /** A confusable fixture channel name. */
  readonly channel?: string
  /** Another fixture home's state folder in place of the target's: the escape's foreign-state refusal. */
  readonly foreignState?: Home
  /** The run's absent sibling `VaultOther` in place of the vault. */
  readonly absentVault?: true
  /** `--confirm-stopped` for a target this controller is running: the deliberate false attestation of a refusal row. */
  readonly falseAttestation?: true
  /** Another spelling or folder inside the target home as its state root (N's native-folder exemption row). */
  readonly stateVariant?: string
}

/** The startup escape's operands for `target`, with each allowance they need. */
export function escapeOperands(run: Run, target: Home, action: "disable-startup" | "enable-startup", options: EscapeOptions = {}): Operands {
  if (options.foreignState && options.stateVariant !== undefined) throw new Error("One state root departure at a time")
  const args = replaced(escapeArgs(run, target, action, options.channel), {
    ...(options.foreignState ? { "--state-root": options.foreignState.roots.state } : {}),
    ...(options.stateVariant !== undefined ? { "--state-root": options.stateVariant } : {}),
    ...(options.absentVault ? { "--vault": `${run.vault}Other` } : {}),
  })
  const allow: Allowance[] = [
    ...(options.foreignState ? [{ type: "foreign-root" as const, flag: "--state-root" as const, from: options.foreignState }] : []),
    ...(options.stateVariant !== undefined ? [{ type: "root-variant" as const, flag: "--state-root" as const, value: options.stateVariant }] : []),
    ...(options.absentVault ? [{ type: "absent-vault" as const }] : []),
    ...(options.channel !== undefined && options.channel !== run.channel ? [{ type: "channel" as const, channel: options.channel }] : []),
    ...(options.falseAttestation ? [{ type: "false-attestation" as const }] : []),
  ]
  return { args, allow }
}

/** N's startup escape on the ordinary lane, run in `caller`'s environment: it never walks the vault's ancestors. */
export async function escapeHelper(homes: Homes, caller: Home, target: Home, action: "disable-startup" | "enable-startup",
    options?: EscapeOptions) {
  const { launch, answer } = ordinaryLaunch(homes.run, escapeOperands(homes.run, target, action, options))
  const child = await homes.helper(caller, launch)
  return { ...child, result: await answer(child) }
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
    typeof ref.bindingID !== "string" || !/^bnd_[A-Za-z0-9_-]{22}$/.test(ref.bindingID) ||
    typeof ref.profileID !== "string" ||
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
    stored.profileID !== ref.profileID ||
    stored.homeRoot !== ref.homeRoot ||
    stored.vault !== ref.vault
  )
    throw new Error("Helper answer does not match the actual reference")
  return { home, service: ref.serviceID, grant: ref.homeGrantID, binding: ref.bindingID, profile: ref.profileID }
}

type AddressAction = Pick<Extract<AddressPlan, { step: "restore-higher" }>, "step" | "conflict"> |
  { step: "conflict-below" | "conflict-top" }
/** Mutate only the approved fresh fixture's signed address versions after its exact managed stop. */
export async function signedFixtureAddress(homes: Homes, stopped: Owned,
    installed: Awaited<ReturnType<typeof enrolledReference>>, action: AddressAction, publisher: AddressPlan["publisher"] = "FixtureB") {
  if (stopped.home !== installed.home || stopped.home.name !== publisher ||
      (publisher === "FixtureA" && action.step === "conflict-below"))
    throw new Error("Not the commissioned stopped fixture publisher")
  const { service, grant, binding, profile } = installed
  const bootStartedAt = await homes.proveStoppedBoot(stopped)
  const fixture = controlled(homes, {
    type: "fixture-address", fixtureAncestry: process.platform === "win32",
    action: { ...action, publisher, service, grant, binding, profile, bootStartedAt },
  })
  const result = await homes.helper(stopped.home, fixture)
  if (result.code !== 0) throw new Error("The real signed-address fixture did not exit cleanly; inspect only this child's private log")
  return fixture.addressResult()
}

/**
 * Co-owner check 1's `later-profile-end` on the exact cleanly stopped publisher, with every fixture home stopped
 * (the caller proves the others). N's own issuer and guarded writer; see `interlink-homes-profile-end.ts`.
 */
export async function laterProfileEnd(homes: Homes, stopped: Owned, installed: Awaited<ReturnType<typeof enrolledReference>>) {
  if (stopped.home !== installed.home || stopped.home.name !== "FixtureA") throw new Error("Not the commissioned stopped A")
  const { service, grant, binding, profile } = installed
  await homes.proveStoppedBoot(stopped)
  const fixture = controlled(homes, {
    type: "profile-end", fixtureAncestry: process.platform === "win32",
    action: { publisher: "FixtureA", service, grant, binding, profile },
  })
  const result = await homes.helper(stopped.home, fixture)
  if (result.code !== 0) throw new Error("The real profile-end fixture did not exit cleanly; inspect only this child's private log")
  return fixture.profileEndResult()
}

/**
 * Check 1's control: the registry guard held while every home is stopped, so B's next attach meets it. The holder is
 * spawned on the exact stopped anchor home (`Homes.stoppedAuxiliary`), never a service. Same release contract as
 * `holdRegistry`.
 */
export async function holdRegistryStopped(homes: Homes, anchor: Home, fixtureAncestry: boolean, maxHoldMs: number) {
  const launch = controlled(homes, { type: "registry-guard", mode: "hold", fixtureAncestry, maxHoldMs })
  const child = await homes.stoppedAuxiliary(anchor, launch)
  return guardHold(homes, launch, child)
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

/** `accountVault`: whether the suite is Windows' ordinary custody smoke, the one run whose input names a vault folder. */
export async function loadRun(file: string, accountVault = false) {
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
  // Before anything is allocated: an account-folder vault belongs to exactly that suite, on Windows.
  if ((input.vaultParent !== undefined) !== accountVault || (accountVault && process.platform !== "win32"))
    throw new Error("The account-folder fixture vault belongs to Windows' ordinary custody smoke only")
  // N's own read-only parent-folder walk, loaded only for that run (CP-ocp-114 2.1).
  const custody = accountVault ? (await import("../../../../src/acf/interlink/network/store")).custody : undefined
  return allocate(input, custody)
}
