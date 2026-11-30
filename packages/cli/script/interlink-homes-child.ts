// CP-ocp-115: programmatic test carrier. An ordinary CLI boot never imports this file or its fixture wrapper.
import type { InterlinkTestComposition } from "@opencode/server/interlink-test"
import { Effect } from "effect"
import { lstat, readFile, realpath } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { type ControlPlan, fixtureClock, fixtureCuts, issuedLoopbackPort, listenerLoss } from "./interlink-homes-controls"
import { createdFixtureHome } from "./interlink-homes-fixture-home"

async function serviceConfigName() {
  const { OPENCODE_CHANNEL: channel } = await import("../src/version")
  const { ServiceConfig } = await import("../src/services/service-config")
  return ServiceConfig.filename(channel)
}

/** The launcher shape's other data and state base folders a case may point it at (CP-ocp-114 §14.21's renamed rows). */
const renamedBases = { data: ["data", "data-renamed"], state: ["state", "state-renamed"] } as const

async function ownedFixture() {
  const testHome = process.env.OPENCODE_TEST_HOME
  const shaped = process.env.OPENCODE_FIXTURE_HOME
  const token = process.env.OPENCODE_FIXTURE_RUN
  // The fixture shape names the home as native's test home. The ACF launcher's shape (CP-ocp-114 §14.21 H-NO-TEST-HOME)
  // leaves that variable unset and names the home only for this carrier, through a variable no product code reads.
  const launcher = testHome === undefined && shaped !== undefined
  const home = launcher ? shaped : testHome
  if (!home || !path.isAbsolute(home) || !token || !process.send || (testHome !== undefined && shaped !== undefined))
    throw new Error("Child lacks an owned fixture binding")
  // The home itself, or (N's C-4 alias start) a link beside it in the same marked run naming a home that run's
  // controller created.
  const named = await lstat(home)
  const real = await realpath(home)
  if (
    named.isSymbolicLink()
      ? path.dirname(real) !== path.dirname(home) || !(await createdFixtureHome(path.dirname(home), real, await serviceConfigName()))
      : !named.isDirectory() || path.relative(home, real) !== ""
  )
    throw new Error("Child lacks an owned fixture binding")
  // The marked run root: the home's parent, or (launcher shape only, a copy nested in its original) the parent of the
  // created fixture home that holds it.
  let parent = path.dirname(home)
  if (launcher && !(await lstat(path.join(parent, "owner.json")).catch(() => undefined))) {
    if (!(await createdFixtureHome(path.dirname(parent), parent, await serviceConfigName())))
      throw new Error("Child lacks an owned fixture binding")
    parent = path.dirname(parent)
  }
  const marker = path.join(parent, "owner.json")
  const config = path.join(home, "config")
  const work = path.join(home, "work")
  const tmp = path.join(home, "tmp")
  const mark = await lstat(marker)
  if (!mark.isFile() || mark.nlink !== 1) throw new Error("Child requires an unlinked owner marker")
  const root = JSON.parse(await readFile(marker, "utf8"))
  const bases = (names: readonly string[]) => names.map((name) => path.join(home, name))
  const data = launcher ? bases(renamedBases.data) : bases(["data"])
  const state = launcher ? bases(renamedBases.state) : bases(["state"])
  const profile = path.join(parent, "Profile")
  if (
    root.run !== token ||
    root.credentials !== true ||
    !data.includes(process.env.XDG_DATA_HOME ?? "") ||
    process.env.OPENCODE_DB !== path.join(process.env.XDG_DATA_HOME ?? "", "opencode", "Fixture.db") ||
    process.env.XDG_CONFIG_HOME !== config ||
    (launcher
      ? "OPENCODE_CONFIG_DIR" in process.env || process.env.HOME !== profile ||
        (process.platform === "win32" && process.env.USERPROFILE !== profile)
      : process.env.OPENCODE_CONFIG_DIR !== path.join(config, "opencode")) ||
    !state.includes(process.env.XDG_STATE_HOME ?? "") ||
    process.env.OPENCODE_SYSTEM_TMPDIR !== tmp ||
    process.env.OPENCODE_TEST_TMPDIR !== tmp ||
    !(await lstat(work)).isDirectory() ||
    path.relative(path.join(real, "work"), await realpath(work)) !== ""
  )
    throw new Error("Child fixture root tuple does not match its controller")
  // The generic test preload clears a potentially live work folder. Restore only this checked fixture path.
  process.env.OPENCODE_WORK_DIR = work
  return { home, launcher }
}

function receive() {
  return new Promise<ControlPlan>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("No fixture child plan")), 25_000)
    process.once("message", (input: ControlPlan) => {
      clearTimeout(timer)
      resolve(input)
    })
    process.send?.({ type: "ready" })
  })
}

function exchange(event: Record<string, unknown>, expected: string, within: number) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer)
      process.off("message", message)
      process.off("disconnect", disconnect)
      if (error) reject(error)
      else resolve()
    }
    const message = (answer: { type?: string }) => {
      if (answer?.type === expected) finish()
    }
    const disconnect = () => finish(new Error("Owned fixture controller disconnected"))
    const timer = setTimeout(() => finish(new Error(`No owned fixture ${expected} within its bound`)), within)
    process.on("message", message)
    process.once("disconnect", disconnect)
    if (!process.connected || !process.send) return disconnect()
    try {
      process.send(event)
    } catch {
      disconnect()
    }
  })
}

async function registryRole(home: string, plan: Extract<ControlPlan, { type: "registry-guard" }>) {
  if (plan.fixtureAncestry !== (process.platform === "win32") || !(plan.mode === "probe" || plan.mode === "hold"))
    throw new Error("Invalid fixture registry plan")
  if (plan.mode === "hold" && (!Number.isSafeInteger(plan.maxHoldMs) || plan.maxHoldMs < 1 || plan.maxHoldMs > 120_000))
    throw new Error("Registry hold must have an explicit finite bound")
  const vault = path.join(path.dirname(home), "Vault")
  if (!(await lstat(vault)).isDirectory() || path.relative(vault, await realpath(vault)) !== "")
    throw new Error("Registry role needs the exact established fixture vault")
  for (const file of ["registry.json", "registry.lock"]) {
    const stat = await lstat(path.join(vault, file))
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Registry role needs the existing fixture store files")
  }
  const { takeFixtureRegistryGuard } = await import("../../server/test/fixture/interlink-homes-registry")
  const release = await takeFixtureRegistryGuard(vault, plan.fixtureAncestry)
  if (plan.mode === "probe") {
    release?.()
    await exchange({ type: "registry-probe", result: release ? "available" : "busy", at: Date.now() }, "received-registry-result", 5_000)
    return
  }
  if (!release) throw new Error("The real fixture registry guard was already busy")
  const heldAt = Date.now()
  try {
    await exchange({ type: "registry-held", at: heldAt }, "release-registry-guard", plan.maxHoldMs)
  } finally {
    release()
  }
  await exchange({ type: "registry-released", at: Date.now(), heldAt }, "received-registry-result", 5_000)
}

/**
 * CP-ocp-114 §14.21 H-NO-TEST-HOME's lease reads and holds: this child's own fixture home or a sibling the run's
 * controller created, in the run's established vault. A probe reports held or free; a hold reports its holder record
 * and keeps the lease (and the guard, if asked) until the controller releases it or the bound ends.
 */
async function homeLeaseRole(home: string, plan: Extract<ControlPlan, { type: "home-lease" }>) {
  if (plan.fixtureAncestry !== (process.platform === "win32") || !(plan.mode === "probe" || plan.mode === "hold"))
    throw new Error("Invalid fixture lease plan")
  if (plan.mode === "hold" && (typeof plan.guard !== "boolean" || !Number.isSafeInteger(plan.maxHoldMs) ||
      plan.maxHoldMs < 1 || plan.maxHoldMs > 120_000))
    throw new Error("Lease hold must have an explicit finite bound")
  const runRoot = path.dirname(home)
  const target = path.join(runRoot, plan.target)
  if (!/^Fixture[A-Za-z0-9-]+$/.test(plan.target) ||
      (target !== home && !(await createdFixtureHome(runRoot, target, await serviceConfigName()))))
    throw new Error("Lease target is not a fixture home this run's controller created")
  const vault = path.join(runRoot, "Vault")
  if (!(await lstat(vault)).isDirectory() || path.relative(vault, await realpath(vault)) !== "")
    throw new Error("Lease role needs the exact established fixture vault")
  const { holdFixtureHomeLease, probeFixtureHomeLease } = await import("../../server/test/fixture/interlink-homes-lease")
  if (plan.mode === "probe") {
    const result = await probeFixtureHomeLease(vault, target, plan.fixtureAncestry)
    await exchange({ type: "home-lease-probe", result, at: Date.now() }, "received-home-lease-result", 5_000)
    return
  }
  const held = await holdFixtureHomeLease(vault, target, plan.fixtureAncestry, plan.guard)
  if (held === "busy") throw new Error("The fixture home's lease or the registry guard was already busy")
  const heldAt = Date.now()
  try {
    await exchange({ type: "home-lease-held", at: heldAt, holder: held.holder, guard: held.guard }, "release-home-lease", plan.maxHoldMs)
  } finally {
    held.release()
  }
  await exchange({ type: "home-lease-released", at: Date.now(), heldAt }, "received-home-lease-result", 5_000)
}

async function addressRole(home: string, plan: Extract<ControlPlan, { type: "fixture-address" }>) {
  if (plan.fixtureAncestry !== (process.platform === "win32")) throw new Error("Wrong fixture address ancestry lane")
  const { OPENCODE_CHANNEL: channel } = await import("../src/version")
  const { ServiceConfig } = await import("../src/services/service-config")
  const base = ServiceConfig.filename(channel)
  const legacy = ServiceConfig.legacyFilename(channel)
  const { useFixtureAddress } = await import("../../server/test/fixture/interlink-homes-address")
  const result = await useFixtureAddress({
    home, channel,
    data: path.join(home, "data", "opencode"),
    state: path.join(home, "state", "opencode"),
    vault: path.join(path.dirname(home), "Vault"),
    registrations: [base, ...(legacy ? [legacy] : []), ...(base !== "service.json" && channel !== "local" ? ["service.json"] : [])],
  }, plan.action)
  await exchange({ type: "fixture-address-result", result }, "received-fixture-address", 5_000)
}

async function profileEndRole(home: string, plan: Extract<ControlPlan, { type: "profile-end" }>) {
  if (plan.fixtureAncestry !== (process.platform === "win32")) throw new Error("Wrong fixture profile-end ancestry lane")
  const { OPENCODE_CHANNEL: channel } = await import("../src/version")
  const { ServiceConfig } = await import("../src/services/service-config")
  const base = ServiceConfig.filename(channel)
  const legacy = ServiceConfig.legacyFilename(channel)
  const { useLaterProfileEnd } = await import("../../server/test/fixture/interlink-homes-profile-end")
  const result = await useLaterProfileEnd({
    home, channel,
    data: path.join(home, "data", "opencode"),
    state: path.join(home, "state", "opencode"),
    vault: path.join(path.dirname(home), "Vault"),
    registrations: [base, ...(legacy ? [legacy] : []), ...(base !== "service.json" && channel !== "local" ? ["service.json"] : [])],
  }, plan.action)
  await exchange({ type: "profile-end-result", result }, "received-profile-end", 5_000)
}

export async function driveFixtureChild() {
  const { home, launcher } = await ownedFixture()
  const plan = await receive()
  if (!(plan?.type === "boot" || plan?.type === "helper" || plan?.type === "registry-guard" || plan?.type === "fixture-address" ||
      plan?.type === "profile-end" || plan?.type === "home-lease"))
    throw new Error("Invalid fixture child plan")
  if (launcher) {
    // The launcher's shape is a service start's alone. What native will see, as this process sees it: the test home
    // variable and config folder variable absent, and the user's home folder native then uses (`util/src/global.ts:19`).
    if (plan.type !== "boot") throw new Error("Only a boot runs in the launcher's environment shape")
    process.send?.({
      type: "fixture-environment",
      testHome: "OPENCODE_TEST_HOME" in process.env ? "present" : "absent",
      configDir: "OPENCODE_CONFIG_DIR" in process.env ? "present" : "absent",
      homedir: os.homedir(),
    })
    // Native would read and change into this folder: never let it run where that is not the run's own profile.
    if (os.homedir() !== process.env.HOME) throw new Error("The launcher-shaped child's home folder is not the run's profile")
  }
  if (plan.fixtureAncestry) {
    if (process.platform !== "win32") throw new Error("Fixture ancestry wrapper is Windows only")
    const { peerStore } = await import("../../server/test/fixture/interlink-peer-store")
    peerStore.stubWalk = true
    process.send?.({ type: "fixture-ancestry" })
  }
  if (plan.type === "helper") {
    const { run } = await import("./interlink-peer")
    const options = new Map(
      plan.args.slice(1).flatMap((arg, index, args) => (index % 2 === 0 ? [[arg, args[index + 1]] as const] : [])),
    )
    // This fixture home by default; N's H-HELPER-TARGET names one other sibling home this run's controller created.
    const target = plan.target === undefined ? home : path.join(path.dirname(home), plan.target)
    if (
      plan.target !== undefined &&
      (!/^Fixture[A-Za-z0-9-]+$/.test(plan.target) || target === home ||
        !(await createdFixtureHome(path.dirname(home), target, await serviceConfigName())))
    )
      throw new Error("Helper's other target is not a fixture home this run's controller created")
    if (
      !["enroll", "retire", "inspect", "renew"].includes(plan.args[0]) ||
      options.get("--home-root") !== target ||
      options.get("--vault") !== path.join(path.dirname(home), "Vault") ||
      options.get("--data-root") !== path.join(target, "data", "opencode") ||
      options.get("--state-root") !== path.join(target, "state", "opencode") ||
      options.get("--config-root") !== path.join(target, "config", "opencode") ||
      options.get("--database") !==
        (plan.target === undefined ? process.env.OPENCODE_DB : path.join(target, "data", "opencode", "Fixture.db"))
    )
      throw new Error("Helper target does not match its fixture")
    const report = (event: Record<string, unknown> & { type: string }) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No controller acknowledgement of ${event.type}`)), 5_000)
        process.once("message", (answer: { type?: string }) => {
          clearTimeout(timer)
          if (answer?.type === `received-${event.type}`) resolve()
          else reject(new Error("Bad controller acknowledgement"))
        })
        process.send?.(event)
      })
    let result: unknown
    try {
      result = await run(plan.args)
    } catch (error) {
      // What the CLI would print (`interlink-peer.ts:130-141`): N's operator message as it is, structured, since this
      // carrier has no CLI catch. The child still fails afterwards, so its exit stays the refusal's.
      const { InterlinkPeerStartup } = await import("@opencode/server/interlink-peer-startup")
      await report({ type: "helper-refused", refusal: {
        operator: error instanceof InterlinkPeerStartup.OperatorError,
        message: error instanceof Error ? error.message : String(error),
      } })
      throw error
    }
    await report({ type: "helper-result", result })
    return
  }
  if (plan.type === "registry-guard") return registryRole(home, plan)
  if (plan.type === "fixture-address") return addressRole(home, plan)
  if (plan.type === "profile-end") return profileEndRole(home, plan)
  if (plan.type === "home-lease") return homeLeaseRole(home, plan)

  if (plan.slowPromptMs !== undefined && path.basename(home) !== "FixtureA")
    throw new Error("S74 delay is limited to the commissioned FixtureA child")
  // C20(c)'s boot publication heartbeat: created only for a boot that asks for it, every other boot's path unchanged.
  const beat = plan.heartbeat === undefined ? undefined : await (async () => {
    const control = plan.heartbeat?.control
    const { heartbeatControls, serviceHeartbeat } = await import("./interlink-homes-heartbeat")
    if (typeof plan.heartbeat !== "object" || plan.heartbeat === null || (control !== undefined && !heartbeatControls.includes(control)))
      throw new Error("Invalid fixture heartbeat plan")
    return serviceHeartbeat(control, (report) => process.send?.(report))
  })()
  const cuts = fixtureCuts(plan.cuts ?? [], beat
    ? (event) => {
      beat.cut(event)
      process.send?.(event)
    }
    : (event) => process.send?.(event))
  const { arm, cut, observe, resume } = cuts
  const listener = plan.listenerFault === true ? listenerLoss((event) => process.send?.(event)) : undefined
  let lastArm = 0
  let lastClock = 0
  const release = (reply: { readonly type?: string; readonly sequence?: number; readonly instruction?: Parameters<typeof arm>[0] }) => {
    if (typeof reply?.sequence !== "number") return
    if (reply.type === "clock-beacon" && reply.sequence === lastClock + 1) {
      // `zone`: this process's own time zone, in which native renders local times (Bun's test runner runs it in UTC).
      process.send?.({ type: "clock-beacon", sequence: ++lastClock, cutSequence: cuts.sequence,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...fixtureClock() })
      return
    }
    if (reply.type === "arm-cut") {
      const sequence = reply.sequence
      try {
        if (sequence !== ++lastArm || !reply.instruction) throw new Error("Unexpected fixture arm request")
        arm(reply.instruction)
        process.send?.({ type: "arm-cut-accepted", sequence, instruction: reply.instruction })
      } catch {
        process.send?.({ type: "arm-cut-refused", sequence })
      }
      return
    }
    if (reply.type === "resume") {
      // The release fence, sent only for a registered hold and immediately before its resolver: every cut this child
      // emitted before the held work continues has a sequence at most this one. A missing or used hold is refused.
      const sequence = reply.sequence
      const released = resume(sequence, () =>
        process.send?.({ type: "resumed", sequence, cutSequence: cuts.sequence, ...fixtureClock() }))
      if (!released) process.send?.({ type: "resume-refused", sequence })
    }
    if (reply.type === "close-listener" && listener && !listener.close(reply.sequence))
      process.send?.({ type: "listener-close-refused", sequence: reply.sequence })
  }
  process.on("message", release)
  const carrier: InterlinkTestComposition = {
    kernel: { cut, settings: plan.kernelSettings },
    network: {
      cut,
      store: {
        cut: (name) => {
          observe(`n.store.${name}`)
        },
      },
      transport: {
        beforeBind: () =>
          cut("n.listener.before-bind").pipe(
            Effect.andThen(
              plan.listenerOff === true ? Effect.fail(new Error("Fixture listener off comparison")) : Effect.void,
            ),
          ),
        beforePublish: beat && plan.heartbeat?.control !== undefined
          ? () => cut("n.address.before-publish").pipe(Effect.andThen(Effect.promise(() => beat.control())))
          : () => cut("n.address.before-publish"),
        afterOpen: (server) => {
          let sequence: number | undefined
          try {
            sequence = observe("n.listener.after-open", plan.witnessListener ? issuedLoopbackPort(server) : undefined)
            listener?.capture(server, sequence)
          } catch {
            // A missing fixture handle fails the test control, not the real N setup.
            process.send?.({ type: "listener-capture-failed", sequence: sequence ?? observe("n.listener.after-open") })
          }
        },
        beforeOpen: () => cut("n.dispatch.before-open"),
        afterHello: () => cut("n.transport.after-hello"),
      },
    },
  }
  const removePrompt = plan.slowPromptMs === undefined ? undefined
    : (await import("./interlink-homes-first-prompt")).installS74Prompt(plan.slowPromptMs, (event) => process.send?.(event))
  // The run's terminal fence (`returnFence`): every cut this child emitted has a sequence at most `cutSequence`. Waits
  // at most five seconds for the controller's acknowledgement, so the message is delivered before the child exits.
  const returned = (outcome: "returned" | "threw") =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        process.off("message", acknowledged)
        resolve()
      }
      const acknowledged = (answer: { readonly type?: string }) => {
        if (answer?.type === "received-boot-returned") done()
      }
      const timer = setTimeout(done, 5_000)
      process.on("message", acknowledged)
      process.send?.({ type: "boot-returned", outcome, exitCode: typeof process.exitCode === "number" ? process.exitCode : null,
        cutSequence: cuts.sequence, ...fixtureClock() })
    })
  let outcome: "returned" | "threw" = "threw"
  try {
    const { ServerProcess } = await import("../src/server-process")
    await Effect.runPromise(ServerProcess.run({ mode: "service" }, carrier))
    outcome = "returned"
  } finally {
    removePrompt?.()
    process.off("message", release)
    if (plan.returnFence === true) await returned(outcome)
  }
}

// `bun test <this exact file>` provides the existing fixture wrapper's mock.module capability.
// Importing the adapter from a test leaves it inert until the test invokes driveFixtureChild.
if (import.meta.main && process.send) {
  const { test } = await import("bun:test")
  test("CP-ocp-115 owned composition child", driveFixtureChild, 10 * 60_000)
}
