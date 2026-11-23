// CP-ocp-115: programmatic test carrier. An ordinary CLI boot never imports this file or its fixture wrapper.
import type { InterlinkTestComposition } from "@opencode/server/interlink-test"
import { Effect } from "effect"
import { lstat, readFile, realpath } from "node:fs/promises"
import path from "node:path"
import { type ControlPlan, fixtureClock, fixtureCuts, issuedLoopbackPort, lagSampler, listenerLoss } from "./interlink-homes-controls"
import { createdFixtureHome } from "./interlink-homes-fixture-home"

async function serviceConfigName() {
  const { OPENCODE_CHANNEL: channel } = await import("../src/version")
  const { ServiceConfig } = await import("../src/services/service-config")
  return ServiceConfig.filename(channel)
}

async function ownedFixture() {
  const home = process.env.OPENCODE_TEST_HOME
  const token = process.env.OPENCODE_FIXTURE_RUN
  if (!home || !path.isAbsolute(home) || !token || !process.send) throw new Error("Child lacks an owned fixture binding")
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
  const parent = path.dirname(home)
  const marker = path.join(parent, "owner.json")
  const state = path.join(home, "state")
  const config = path.join(home, "config")
  const work = path.join(home, "work")
  const tmp = path.join(home, "tmp")
  const mark = await lstat(marker)
  if (!mark.isFile() || mark.nlink !== 1) throw new Error("Child requires an unlinked owner marker")
  const root = JSON.parse(await readFile(marker, "utf8"))
  if (
    root.run !== token ||
    root.credentials !== true ||
    process.env.OPENCODE_DB !== path.join(home, "data", "opencode", "Fixture.db") ||
    process.env.XDG_DATA_HOME !== path.join(home, "data") ||
    process.env.XDG_CONFIG_HOME !== config ||
    process.env.OPENCODE_CONFIG_DIR !== path.join(config, "opencode") ||
    process.env.XDG_STATE_HOME !== state ||
    process.env.OPENCODE_SYSTEM_TMPDIR !== tmp ||
    process.env.OPENCODE_TEST_TMPDIR !== tmp ||
    !(await lstat(work)).isDirectory() ||
    path.relative(path.join(real, "work"), await realpath(work)) !== ""
  )
    throw new Error("Child fixture root tuple does not match its controller")
  // The generic test preload clears a potentially live work folder. Restore only this checked fixture path.
  process.env.OPENCODE_WORK_DIR = work
  return home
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
  const home = await ownedFixture()
  const plan = await receive()
  if (!(plan?.type === "boot" || plan?.type === "helper" || plan?.type === "registry-guard" || plan?.type === "fixture-address" ||
      plan?.type === "profile-end"))
    throw new Error("Invalid fixture child plan")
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

  if (plan.slowPromptMs !== undefined && path.basename(home) !== "FixtureA")
    throw new Error("S74 delay is limited to the commissioned FixtureA child")
  const cuts = fixtureCuts(plan.cuts ?? [], (event) => process.send?.(event))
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
        beforePublish: () => cut("n.address.before-publish"),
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
  try {
    const { ServerProcess } = await import("../src/server-process")
    // H2c: the window opens after the module graph loaded and before the native service runs, so a slow import on
    // either boot is not counted as boot work; it closes when the controller asks, once, after authenticated ready.
    if (plan.lagWindow === true) {
      const window = lagSampler()
      let read = false
      const report = (reply: { readonly type?: string; readonly sequence?: number }) => {
        if (reply?.type !== "lag-window" || reply.sequence !== 1 || read) return
        read = true
        process.off("message", report)
        process.send?.({ type: "lag-window", sequence: 1, window: window.read(), ...fixtureClock() })
      }
      process.on("message", report)
    }
    await Effect.runPromise(ServerProcess.run({ mode: "service" }, carrier))
  } finally {
    removePrompt?.()
    process.off("message", release)
  }
}

// `bun test <this exact file>` provides the existing fixture wrapper's mock.module capability.
// Importing the adapter from a test leaves it inert until the test invokes driveFixtureChild.
if (import.meta.main && process.send) {
  const { test } = await import("bun:test")
  test("CP-ocp-115 owned composition child", driveFixtureChild, 10 * 60_000)
}
